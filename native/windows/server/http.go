package server

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"reflect"
	"strings"
	"unicode/utf8"
)

var errConflict = errors.New("ID already exists")

type problem struct {
	status  int
	message string
}

func (e problem) Error() string { return e.message }
func invalid(s string) error    { return problem{422, s} }

type requestBodyKey struct{}

func readBody(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
	if err != nil {
		var max *http.MaxBytesError
		if errors.As(err, &max) {
			return nil, problem{413, "Request body exceeds 64 KiB"}
		}
		return nil, problem{400, "Could not read request body"}
	}
	if !utf8.Valid(data) {
		return nil, problem{400, "Request body must be UTF-8"}
	}
	return data, nil
}

func decode[T any](r *http.Request) (T, error) {
	var out T
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if media != "application/json" {
		return out, problem{415, "Content-Type must be application/json"}
	}
	data, _ := r.Context().Value(requestBodyKey{}).([]byte)
	data = bytes.Trim(data, " \t\r\n")
	if len(data) == 0 || data[0] != '{' || !knownJSONFields(data, reflect.TypeFor[T]()) || json.Unmarshal(data, &out) != nil {
		return out, problem{400, "Expected one valid JSON object with recognized fields"}
	}
	return out, nil
}

// encoding/json accepts case-insensitive key matches. Check keys against
// their exact wire names before decoding, including embedded and nested DTOs.
func knownJSONFields(data []byte, t reflect.Type) bool {
	if t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch t.Kind() {
	case reflect.Struct:
		var values map[string]json.RawMessage
		if json.Unmarshal(data, &values) != nil {
			return false
		}
		return knownObjectFields(values, t)
	case reflect.Slice:
		if t.Elem().Kind() != reflect.Struct {
			return true
		}
		var items []json.RawMessage
		if json.Unmarshal(data, &items) != nil {
			return false
		}
		for _, v := range items {
			if !knownJSONFields(v, t.Elem()) {
				return false
			}
		}
	}
	return true
}

func knownObjectFields(values map[string]json.RawMessage, t reflect.Type) bool {
	for k, raw := range values {
		f, ok := wireType(t, k)
		if !ok || !knownJSONFields(raw, f) {
			return false
		}
	}
	return true
}
func wireType(t reflect.Type, k string) (reflect.Type, bool) {
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if f.Anonymous && f.Type.Kind() == reflect.Struct {
			if found, ok := wireType(f.Type, k); ok {
				return found, true
			}
		} else if name, _, _ := strings.Cut(f.Tag.Get("json"), ","); name == k {
			return f.Type, true
		}
	}
	return nil, false
}

func reply(w http.ResponseWriter, status int, body any, err error) {
	if err == nil {
		writeJSON(w, status, body)
		return
	}
	p := problem{500, "Internal server error"}
	switch {
	case errors.As(err, &p):
	case errors.Is(err, sql.ErrNoRows):
		p = problem{404, "Record not found"}
	case errors.Is(err, errConflict):
		p = problem{409, errConflict.Error()}
	default:
		slog.Error("Roost preview request failed", "type", reflect.TypeOf(err))
	}
	writeJSON(w, p.status, map[string]string{"error": p.message})
}
