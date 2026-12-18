package server

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

const sessionLifetime = 12 * time.Hour
const loginWindow = time.Minute
const loginFailures = 5

var usernamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,31}$`)
var unauthorized = problem{401, "Sign-in required"}
var ownerRequired = problem{403, "Only the owner can manage accounts"}

type account struct {
	ID       int64  `json:"id"`
	Username string `json:"username"`
	Role     string `json:"role"`
}
type credentialsInput struct {
	Username string `json:"username"`
	Password string `json:"password"`
}
type setupInput struct {
	credentialsInput
	Code string `json:"setup_code"`
}
type authService struct {
	db         *sql.DB
	setupToken string
	// Serialize password work: each Argon2 invocation allocates 19 MiB.
	hashing   chan struct{}
	failed    int
	windowEnd time.Time
}

func hashPassword(password string, salt []byte) []byte {
	return argon2.IDKey([]byte(password), salt, 2, 19*1024, 1, 32)
}
func validNew(c credentialsInput) bool {
	return usernamePattern.MatchString(c.Username) && len(c.Password) <= 512 && utf8.RuneCountInString(c.Password) >= 15
}
func readCredentials(r *http.Request) (credentialsInput, error) {
	c, e := decode[credentialsInput](r)
	c.normalize()
	return c, e
}
func (c *credentialsInput) normalize() {
	c.Username = strings.ToLower(strings.TrimSpace(c.Username))
}
func issueSession(ctx context.Context, tx *sql.Tx, id int64) (string, error) {
	raw := make([]byte, 32)
	if _, e := rand.Read(raw); e != nil {
		return "", e
	}
	now := time.Now()
	digest := sha256.Sum256(raw)
	if _, e := tx.ExecContext(ctx, `DELETE FROM sessions WHERE expires_at<=?`, now.Unix()); e != nil {
		return "", e
	}
	// Bound concurrent logins per account. Keep the 31 latest existing sessions.
	if _, e := tx.ExecContext(ctx, `DELETE FROM sessions WHERE user_id=? AND token_digest IN (SELECT token_digest FROM sessions WHERE user_id=? ORDER BY expires_at DESC,token_digest LIMIT -1 OFFSET 31)`, id, id); e != nil {
		return "", e
	}
	_, e := tx.ExecContext(ctx, `INSERT INTO sessions(token_digest,user_id,expires_at) VALUES(?,?,?)`, digest[:], id, now.Add(sessionLifetime).Unix())
	return base64.RawURLEncoding.EncodeToString(raw), e
}
func tokenDigest(r *http.Request) ([]byte, error) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || len(r.Header.Values("Authorization")) != 1 || len(token) != 43 {
		return nil, unauthorized
	}
	raw, e := base64.RawURLEncoding.Strict().DecodeString(token)
	if e != nil || len(raw) != 32 {
		return nil, unauthorized
	}
	sum := sha256.Sum256(raw)
	return sum[:], nil
}

func (a *authService) current(r *http.Request) (account, error) {
	var u account
	digest, e := tokenDigest(r)
	if e != nil {
		return u, e
	}
	e = a.db.QueryRowContext(r.Context(), `SELECT u.id,u.username,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_digest=? AND s.expires_at>?`, digest, time.Now().Unix()).Scan(&u.ID, &u.Username, &u.Role)
	if errors.Is(e, sql.ErrNoRows) {
		e = unauthorized
	}
	return u, e
}
func (a *authService) passwordSlot(w http.ResponseWriter) bool {
	select {
	case a.hashing <- struct{}{}:
		return true
	default:
		w.Header().Set("Retry-After", "1")
		reply(w, 0, nil, problem{429, "Password verification is busy; try again"})
		return false
	}
}
func (a *authService) release() { <-a.hashing }
func (a *authService) needsSetup(ctx context.Context) (bool, error) {
	var present bool
	e := a.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE role='owner')`).Scan(&present)
	return !present, e
}
func (a *authService) create(w http.ResponseWriter, r *http.Request, bootstrap bool) {
	ctx := r.Context()
	role := "member"
	var c credentialsInput
	var e error
	if bootstrap {
		empty, e := a.needsSetup(ctx)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		if !empty {
			reply(w, 0, nil, problem{409, "Owner is already set up"})
			return
		}
		input, err := decode[setupInput](r)
		if err != nil {
			reply(w, 0, nil, err)
			return
		}
		if len(input.Code) != 64 || subtle.ConstantTimeCompare([]byte(input.Code), []byte(a.setupToken)) != 1 {
			reply(w, 0, nil, problem{403, "A valid owner setup code is required"})
			return
		}
		c = input.credentialsInput
		c.normalize()
		role = "owner"
	} else {
		c, e = readCredentials(r)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
	}
	if !validNew(c) {
		reply(w, 0, nil, invalid("Use a 3–32 character username and a password of at least 15 characters and at most 512 bytes"))
		return
	}
	if !a.passwordSlot(w) {
		return
	}
	defer a.release()
	salt := make([]byte, 16)
	if _, e = rand.Read(salt); e != nil {
		reply(w, 0, nil, e)
		return
	}
	hash := hashPassword(c.Password, salt)
	tx, e := a.db.BeginTx(ctx, nil)
	if e != nil {
		reply(w, 0, nil, e)
		return
	}
	defer tx.Rollback()
	if !bootstrap {
		digest, err := tokenDigest(r)
		var allowed bool
		if err == nil {
			err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_digest=? AND s.expires_at>? AND u.role='owner')`, digest, time.Now().Unix()).Scan(&allowed)
		}
		if err == nil && !allowed {
			err = unauthorized
		}
		if err != nil {
			reply(w, 0, nil, err)
			return
		}
	}
	query := `INSERT INTO users(username,role,password_salt,password_hash,created_at) VALUES(?,?,?,?,?) ON CONFLICT(username) DO NOTHING RETURNING id`
	if bootstrap {
		query = `INSERT INTO users(username,role,password_salt,password_hash,created_at) SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users WHERE role='owner') ON CONFLICT DO NOTHING RETURNING id`
	}
	u := account{Username: c.Username, Role: role}
	e = tx.QueryRowContext(ctx, query, u.Username, u.Role, salt, hash, time.Now().Unix()).Scan(&u.ID)
	if errors.Is(e, sql.ErrNoRows) {
		message := "Username already exists"
		if bootstrap {
			message = "Owner is already set up"
		}
		e = problem{409, message}
	}
	var token string
	if e == nil && bootstrap {
		token, e = issueSession(ctx, tx, u.ID)
	}
	if e == nil {
		e = tx.Commit()
	}
	if e == nil && bootstrap {
		w.Header().Set("X-Roost-Session", token)
	}
	reply(w, 201, u, e)
}

// The password slot serializes reads and writes of the loopback peer's budget.
func (a *authService) loginWait(now time.Time) int {
	if !now.Before(a.windowEnd) {
		a.failed = 0
	}
	if a.failed < loginFailures {
		return 0
	}
	return int((a.windowEnd.Sub(now) + time.Second - 1) / time.Second)
}
func (a *authService) signIn(w http.ResponseWriter, r *http.Request) {
	c, e := readCredentials(r)
	if e != nil {
		reply(w, 0, nil, e)
		return
	}
	if !a.passwordSlot(w) {
		return
	}
	defer a.release()
	if wait := a.loginWait(time.Now()); wait > 0 {
		w.Header().Set("Retry-After", strconv.Itoa(wait))
		reply(w, 0, nil, problem{429, "Too many sign-in attempts; try again shortly"})
		return
	}
	deny := func() {
		if a.failed == 0 {
			a.windowEnd = time.Now().Add(loginWindow)
		}
		a.failed++
		reply(w, 0, nil, problem{401, "Invalid username or password"})
	}
	if !usernamePattern.MatchString(c.Username) || len(c.Password) > 512 {
		deny()
		return
	}
	ctx := r.Context()
	var u account
	var salt, hash []byte
	e = a.db.QueryRowContext(ctx, `SELECT id,username,role,password_salt,password_hash FROM users WHERE username=?`, c.Username).Scan(&u.ID, &u.Username, &u.Role, &salt, &hash)
	found := e == nil
	if errors.Is(e, sql.ErrNoRows) {
		salt = make([]byte, 16)
		hash = make([]byte, 32)
	} else if e != nil {
		reply(w, 0, nil, e)
		return
	}
	match := subtle.ConstantTimeCompare(hashPassword(c.Password, salt), hash)
	if !found || match != 1 {
		deny()
		return
	}
	tx, e := a.db.BeginTx(ctx, nil)
	if e != nil {
		reply(w, 0, nil, e)
		return
	}
	defer tx.Rollback()
	token, e := issueSession(ctx, tx, u.ID)
	if e == nil {
		e = tx.Commit()
	}
	if e == nil {
		w.Header().Set("X-Roost-Session", token)
	}
	reply(w, 200, u, e)
}
func (a *authService) routes(public, private *http.ServeMux) {
	public.HandleFunc("GET /api/v1/auth/setup", func(w http.ResponseWriter, r *http.Request) {
		needs, e := a.needsSetup(r.Context())
		status := map[string]bool{"needs_setup": needs}
		if needs {
			status["setup_code_required"] = true
		}
		reply(w, 200, status, e)
	})
	public.HandleFunc("POST /api/v1/auth/setup", func(w http.ResponseWriter, r *http.Request) { a.create(w, r, true) })
	public.HandleFunc("POST /api/v1/auth/sign-in", a.signIn)
	private.HandleFunc("GET /api/v1/auth/session", func(w http.ResponseWriter, r *http.Request) {
		u, _ := r.Context().Value(accountKey{}).(account)
		writeJSON(w, 200, u)
	})
	private.HandleFunc("POST /api/v1/auth/sign-out", func(w http.ResponseWriter, r *http.Request) {
		digest, e := tokenDigest(r)
		if e == nil {
			_, e = a.db.ExecContext(r.Context(), `DELETE FROM sessions WHERE token_digest=?`, digest)
		}
		if e != nil {
			reply(w, 0, nil, e)
			return
		}

		w.WriteHeader(204)
	})
	private.HandleFunc("POST /api/v1/accounts", requireOwner(func(w http.ResponseWriter, r *http.Request) { a.create(w, r, false) }))
	private.HandleFunc("GET /api/v1/accounts", requireOwner(func(w http.ResponseWriter, r *http.Request) {
		rows, e := a.db.QueryContext(r.Context(), `SELECT id,username,role FROM users ORDER BY id`)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		defer rows.Close()
		accounts := []account{}
		for rows.Next() {
			var u account
			if e = rows.Scan(&u.ID, &u.Username, &u.Role); e != nil {
				reply(w, 0, nil, e)
				return
			}
			accounts = append(accounts, u)
		}
		reply(w, 200, accounts, rows.Err())
	}))
}

type accountKey struct{}

func (a *authService) requireSession(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, e := a.current(r)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), accountKey{}, u)))
	})
}
func requireOwner(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u, _ := r.Context().Value(accountKey{}).(account)
		if u.Role != "owner" {
			reply(w, 0, nil, ownerRequired)
			return
		}
		next(w, r)
	}
}
