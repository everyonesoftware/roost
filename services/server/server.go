package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"regexp"
	"strings"

	_ "modernc.org/sqlite"
)

type device struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Provider  string `json:"provider"`
	Kind      string `json:"kind"`
	Mode      string `json:"mode,omitempty"`
	Setpoint  *int   `json:"setpoint_f,omitempty"`
	On        *bool  `json:"on,omitempty"`
	Simulated bool   `json:"simulated"`
}
type newDevice struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Provider string `json:"provider"`
	Kind     string `json:"kind"`
}
type settings struct {
	Mode     *string `json:"mode,omitempty"`
	Setpoint *int    `json:"setpoint_f,omitempty"`
	On       *bool   `json:"on,omitempty"`
}
type action struct {
	DeviceID string `json:"device_id"`
	settings
}
type sceneInput struct {
	Name    string   `json:"name"`
	Actions []action `json:"actions"`
}
type scene struct {
	ID string `json:"id"`
	sceneInput
}
type section struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	DeviceIDs []string `json:"device_ids"`
}
type dashboard struct {
	Sections []section `json:"sections"`
}
type integration struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

var providers = []integration{{"kasa", "TP-Link Kasa"}, {"daikin", "Daikin"}, {"mysa", "Mysa"}, {"samsung", "Samsung"}, {"eufy", "Eufy"}, {"zigbee", "Generic Zigbee"}}
var identifier = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)
var errConflict = errors.New("ID already exists")

type problem struct {
	status  int
	message string
}

func (e problem) Error() string { return e.message }
func invalid(s string) error    { return problem{422, s} }
func nameOK(s string) bool      { return len(s) > 0 && len(s) <= 120 }
func providerOK(id string) bool {
	for _, p := range providers {
		if p.ID == id {
			return true
		}
	}
	return false
}

type queryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

func read[T any](ctx context.Context, q queryer, kind, id string) (T, error) {
	var v T
	var raw []byte
	err := q.QueryRowContext(ctx, `SELECT body FROM records WHERE kind=? AND id=?`, kind, id).Scan(&raw)
	if err == nil {
		err = json.Unmarshal(raw, &v)
	}
	return v, err
}
func list[T any](ctx context.Context, q queryer, kind string) ([]T, error) {
	rows, err := q.QueryContext(ctx, `SELECT body FROM records WHERE kind=? ORDER BY id`, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []T{}
	for rows.Next() {
		var b []byte
		var v T
		if err = rows.Scan(&b); err != nil {
			return nil, err
		}
		if err = json.Unmarshal(b, &v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}
func writeRecord(ctx context.Context, q queryer, kind, id string, v any, insertOnly bool) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	stmt := `INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body`
	if insertOnly {
		stmt = `INSERT INTO records(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO NOTHING`
	}
	result, err := q.ExecContext(ctx, stmt, kind, id, raw)
	if err != nil {
		return err
	}
	if insertOnly {
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return errConflict
		}
	}
	return nil
}
func decode[T any](w http.ResponseWriter, r *http.Request) (T, error) {
	var value T
	ct, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if ct != "application/json" {
		return value, problem{415, "Content-Type must be application/json"}
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
	if err != nil {
		var max *http.MaxBytesError
		if errors.As(err, &max) {
			return value, problem{413, "Request body exceeds 64 KiB"}
		}
		return value, problem{400, "Could not read request body"}
	}
	d := json.NewDecoder(strings.NewReader(string(data)))
	d.DisallowUnknownFields()
	if d.Decode(&value) != nil || d.Decode(new(any)) != io.EOF {
		return value, problem{400, "Expected one valid JSON object"}
	}
	return value, nil
}
func output(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Debug("write response", "error", err)
	}
}
func reply(w http.ResponseWriter, status int, body any, err error) {
	if err == nil {
		output(w, status, body)
		return
	}
	p := problem{500, "Internal server error"}
	switch {
	case errors.As(err, &p):
	case errors.Is(err, sql.ErrNoRows):
		p = problem{404, "Record not found"}
	case errors.Is(err, errConflict):
		p = problem{409, err.Error()}
	default:
		slog.Error("request failed", "error", err)
	}
	output(w, p.status, map[string]string{"error": p.message})
}
func apply(d device, s settings) (device, error) {
	if s.Mode == nil && s.Setpoint == nil && s.On == nil {
		return d, invalid("At least one setting is required")
	}
	if s.Mode != nil {
		if d.Kind != "thermostat" {
			return d, invalid("Mode requires a thermostat")
		}
		switch *s.Mode {
		case "heat", "cool", "auto", "off":
			d.Mode = *s.Mode
		default:
			return d, invalid("Mode must be heat, cool, auto, or off")
		}
	}
	if s.Setpoint != nil {
		if d.Kind != "thermostat" || *s.Setpoint < 45 || *s.Setpoint > 90 {
			return d, invalid("Thermostat setpoint must be 45 through 90 °F")
		}
		d.Setpoint = s.Setpoint
	}
	if s.On != nil {
		if d.Kind == "thermostat" {
			return d, invalid("Use thermostat mode instead of a power setting")
		}
		d.On = s.On
	}
	return d, nil
}
func referenced(ctx context.Context, q queryer, id string) (device, error) {
	d, err := read[device](ctx, q, "device", id)
	if errors.Is(err, sql.ErrNoRows) {
		return d, invalid("Unknown device: " + id)
	}
	return d, err
}

func openAPI(path string) (http.Handler, func() error, error) {
	if err := validateDatabasePath(path); err != nil {
		return nil, nil, err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(`CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL,id TEXT NOT NULL,body BLOB NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID;` + accountSchema); err != nil {
		db.Close()
		return nil, nil, err
	}
	public, mux := http.NewServeMux(), http.NewServeMux()
	auth := authService{db: db, hashing: make(chan struct{}, 1)}
	auth.routes(public, mux)
	serveAccounts(public)
	public.Handle("/api/v1/", auth.requireSession(mux))
	public.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		err := db.PingContext(r.Context())
		if err != nil {
			reply(w, 0, nil, problem{503, "Database unavailable"})
			return
		}
		output(w, 200, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /api/v1/integrations", func(w http.ResponseWriter, r *http.Request) {
		output(w, 200, struct {
			Mode      string        `json:"mode"`
			Providers []integration `json:"providers"`
		}{"simulation", providers})
	})
	mux.HandleFunc("GET /api/v1/devices", func(w http.ResponseWriter, r *http.Request) {
		v, e := list[device](r.Context(), db, "device")
		reply(w, 200, v, e)
	})
	mux.HandleFunc("POST /api/v1/devices", func(w http.ResponseWriter, r *http.Request) {
		in, e := decode[newDevice](w, r)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		in.Name = strings.TrimSpace(in.Name)
		if !identifier.MatchString(in.ID) || !nameOK(in.Name) || !providerOK(in.Provider) {
			reply(w, 0, nil, invalid("Valid ID, name, and provider are required"))
			return
		}
		d := device{ID: in.ID, Name: in.Name, Provider: in.Provider, Kind: in.Kind, Simulated: true}
		switch d.Kind {
		case "thermostat":
			d.Mode = "off"
			n := 68
			d.Setpoint = &n
		case "light", "switch", "lock":
			on := d.Kind == "lock"
			d.On = &on
		default:
			reply(w, 0, nil, invalid("Kind must be thermostat, light, switch, or lock"))
			return
		}
		e = writeRecord(r.Context(), db, "device", d.ID, d, true)
		reply(w, 201, d, e)
	})
	mux.HandleFunc("PATCH /api/v1/devices/{id}", func(w http.ResponseWriter, r *http.Request) {
		s, e := decode[settings](w, r)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		ctx := r.Context()
		tx, e := db.BeginTx(ctx, nil)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		defer tx.Rollback()
		d, e := read[device](ctx, tx, "device", r.PathValue("id"))
		if e == nil {
			d, e = apply(d, s)
		}
		if e == nil {
			e = writeRecord(ctx, tx, "device", d.ID, d, false)
		}
		if e == nil {
			e = tx.Commit()
		}
		reply(w, 200, d, e)
	})
	mux.HandleFunc("GET /api/v1/dashboard", func(w http.ResponseWriter, r *http.Request) {
		v, e := read[dashboard](r.Context(), db, "dashboard", "home")
		if errors.Is(e, sql.ErrNoRows) {
			v.Sections = []section{}
			e = nil
		}
		reply(w, 200, v, e)
	})
	mux.HandleFunc("PUT /api/v1/dashboard", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		v, e := decode[dashboard](w, r)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		if v.Sections == nil {
			v.Sections = []section{}
		}
		seen := map[string]bool{}
		for i := range v.Sections {
			s := &v.Sections[i]
			s.Name = strings.TrimSpace(s.Name)
			if !identifier.MatchString(s.ID) || !nameOK(s.Name) || seen[s.ID] {
				reply(w, 0, nil, invalid("Sections need unique IDs and nonempty names"))
				return
			}
			seen[s.ID] = true
			if s.DeviceIDs == nil {
				s.DeviceIDs = []string{}
			}
			pinned := map[string]bool{}
			for _, id := range s.DeviceIDs {
				if pinned[id] {
					reply(w, 0, nil, invalid("A device can only appear once per section"))
					return
				}
				pinned[id] = true
				if _, e = referenced(ctx, db, id); e != nil {
					reply(w, 0, nil, e)
					return
				}
			}
		}
		e = writeRecord(ctx, db, "dashboard", "home", v, false)
		reply(w, 200, v, e)
	})
	mux.HandleFunc("GET /api/v1/scenes", func(w http.ResponseWriter, r *http.Request) {
		v, e := list[scene](r.Context(), db, "scene")
		reply(w, 200, v, e)
	})
	mux.HandleFunc("PUT /api/v1/scenes/{id}", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		v, e := decode[sceneInput](w, r)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		v.Name = strings.TrimSpace(v.Name)
		id := r.PathValue("id")
		if !identifier.MatchString(id) || !nameOK(v.Name) || len(v.Actions) == 0 || len(v.Actions) > 100 {
			reply(w, 0, nil, invalid("A valid ID, name, and 1–100 actions are required"))
			return
		}
		seen := map[string]bool{}
		for _, a := range v.Actions {
			if seen[a.DeviceID] {
				reply(w, 0, nil, invalid("Combine all settings for each device in a single action"))
				return
			}
			seen[a.DeviceID] = true
			d, e := referenced(ctx, db, a.DeviceID)
			if e == nil {
				_, e = apply(d, a.settings)
			}
			if e != nil {
				reply(w, 0, nil, e)
				return
			}
		}
		s := scene{id, v}
		e = writeRecord(ctx, db, "scene", id, s, false)
		reply(w, 200, s, e)
	})
	mux.HandleFunc("POST /api/v1/scenes/{id}/run", func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		tx, e := db.BeginTx(ctx, nil)
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		defer tx.Rollback()
		s, e := read[scene](ctx, tx, "scene", r.PathValue("id"))
		if e != nil {
			reply(w, 0, nil, e)
			return
		}
		changed := make([]device, 0, len(s.Actions))
		for _, a := range s.Actions {
			d, e := referenced(ctx, tx, a.DeviceID)
			if e == nil {
				d, e = apply(d, a.settings)
			}
			if e == nil {
				e = writeRecord(ctx, tx, "device", d.ID, d, false)
			}
			if e != nil {
				reply(w, 0, nil, e)
				return
			}
			changed = append(changed, d)
		}
		e = tx.Commit()
		reply(w, 200, struct {
			ID      string   `json:"scene_id"`
			Devices []device `json:"devices"`
		}{s.ID, changed}, e)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		origin := "http://" + r.Host
		if r.TLS != nil {
			origin = "https://" + r.Host
		}
		site := r.Header.Get("Sec-Fetch-Site")
		if o := r.Header.Get("Origin"); (o != "" && o != origin) || (r.Method != "GET" && r.Method != "HEAD" && (site == "cross-site" || site == "same-site")) {
			reply(w, 0, nil, problem{403, "Cross-origin requests are not allowed"})
			return
		}
		public.ServeHTTP(w, r)
	}), db.Close, nil
}
