package server

import (
	"database/sql"
	"strings"
	"testing"
)

func TestSharedSimulationThroughListener(t *testing.T) {
	path := testPath(t)
	url, stop := startTest(t, path)
	owner, _ := setupOwnerTest(t, url)
	call(t, url, "POST", "/api/v1/accounts", memberCredentials, owner, nil, 201)
	member, _ := signInTest(t, url, "/api/v1/auth/sign-in", memberCredentials, 200)
	raw, _ := call(t, url, "GET", "/api/v1/devices", "", member, nil, 200)
	checkJSON(t, raw, `[]`)
	raw, _ = call(t, url, "GET", "/api/v1/scenes", "", member, nil, 200)
	checkJSON(t, raw, `[]`)
	raw, _ = call(t, url, "GET", "/api/v1/dashboard", "", member, nil, 200)
	checkJSON(t, raw, `{"sections":[]}`)
	raw, _ = call(t, url, "GET", "/api/v1/integrations", "", member, nil, 200)
	if !strings.Contains(string(raw), `"mode":"simulation"`) {
		t.Fatal("preview must advertise simulation")
	}
	for _, route := range []string{"discover", "import"} {
		call(t, url, "POST", "/api/v1/integrations/kasa/"+route, `{}`, "", nil, 401)
		call(t, url, "POST", "/api/v1/integrations/kasa/"+route, `{}`, member, nil, 403)
		raw, _ = call(t, url, "POST", "/api/v1/integrations/kasa/"+route, `{}`, owner, nil, 501)
		if !strings.Contains(string(raw), "simulation only") {
			t.Fatal("physical capability must be reported unavailable")
		}
	}
	light := `{"id":"desk","name":"Desk","provider":"kasa","kind":"light"}`
	temp := `{"id":"hall","name":"Hall","provider":"mysa","kind":"thermostat"}`
	call(t, url, "POST", "/api/v1/devices", light, member, nil, 201)
	call(t, url, "POST", "/api/v1/devices", temp, owner, nil, 201)
	call(t, url, "POST", "/api/v1/devices", light, owner, nil, 409)
	call(t, url, "POST", "/api/v1/devices/desk/refresh", `{}`, owner, nil, 404)
	call(t, url, "PATCH", "/api/v1/devices/hall", `{"setpoint_f":68.5}`, member, nil, 400)
	call(t, url, "PATCH", "/api/v1/devices/hall", `{"setpoint_f":91}`, member, nil, 422)
	raw, _ = call(t, url, "PATCH", "/api/v1/devices/hall", `{"mode":"cool","setpoint_f":68.0}`, member, nil, 200)
	if !strings.Contains(string(raw), `"mode":"cool"`) {
		t.Fatal("update was not confirmed")
	}
	_, h := call(t, url, "DELETE", "/api/v1/devices", "", member, nil, 405)
	if h.Get("Allow") != "GET, HEAD, POST" {
		t.Fatalf("wrong Allow: %q", h.Get("Allow"))
	}
	raw, _ = call(t, url, "HEAD", "/api/v1/dashboard", "", member, nil, 200)
	if len(raw) != 0 {
		t.Fatal("HEAD returned a body")
	}
	layout := `{"sections":[{"id":"bed","name":"Bedrooms","device_ids":["hall","desk"]},{"id":"al","name":"All","device_ids":["desk"]}]}`
	raw, _ = call(t, url, "PUT", "/api/v1/dashboard", layout, member, nil, 200)
	checkJSON(t, raw, layout)
	call(t, url, "PUT", "/api/v1/dashboard", `{"sections":[{"id":"bad","name":"Broken","device_ids":["absent"]}]}`, member, nil, 422)
	call(t, url, "PUT", "/api/v1/dashboard", `{"sections":[{"id":"bad","Name":"wrong casing","device_ids":[]}]}`, member, nil, 400)
	raw, _ = call(t, url, "GET", "/api/v1/dashboard", "", owner, nil, 200)
	checkJSON(t, raw, layout)
	scene := `{"name":"Late hours","actions":[{"device_id":"hall","mode":"heat","setpoint_f":71},{"device_id":"desk","on":true}]}`
	call(t, url, "PUT", "/api/v1/scenes/night", scene, owner, nil, 200)
	raw, _ = call(t, url, "POST", "/api/v1/scenes/night/run", "", member, nil, 200)
	if !strings.Contains(string(raw), `"scene_id":"night","devices":[{"id":"hall"`) || !strings.Contains(string(raw), `"setpoint_f":71`) || !strings.Contains(string(raw), `"on":true`) {
		t.Fatalf("wrong scene readback: %s", raw)
	}
	stop()
	url, _ = startTest(t, path)
	raw, _ = call(t, url, "GET", "/api/v1/devices", "", member, nil, 200)
	if !strings.HasPrefix(string(raw), `[{"id":"desk"`) || !strings.Contains(string(raw), `"on":true`) || !strings.Contains(string(raw), `"setpoint_f":71`) {
		t.Fatalf("wrong persisted readback: %s", raw)
	}
	raw, _ = call(t, url, "GET", "/api/v1/dashboard", "", member, nil, 200)
	checkJSON(t, raw, layout)
	raw, _ = call(t, url, "GET", "/api/v1/scenes", "", member, nil, 200)
	if !strings.HasPrefix(string(raw), `[{"id":"night"`) {
		t.Fatalf("wrong persisted scene: %s", raw)
	}
}

func TestFailedSimulationSceneRollsBack(t *testing.T) {
	path := testPath(t)
	url, _ := startTest(t, path)
	owner, _ := setupOwnerTest(t, url)
	call(t, url, "POST", "/api/v1/devices", `{"id":"desk","name":"Desk","provider":"kasa","kind":"light"}`, owner, nil, 201)
	call(t, url, "POST", "/api/v1/devices", `{"id":"hall","name":"Hall","provider":"kasa","kind":"light"}`, owner, nil, 201)
	before, _ := call(t, url, "GET", "/api/v1/devices", "", owner, nil, 200)
	call(t, url, "PUT", "/api/v1/scenes/night", `{"name":"Lights","actions":[{"device_id":"desk","on":true},{"device_id":"hall","on":true}]}`, owner, nil, 200)
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TRIGGER reject_hall BEFORE UPDATE ON records WHEN NEW.kind='device' AND NEW.id='hall' BEGIN SELECT RAISE(ABORT,'fixture rejection'); END`)
	if e := db.Close(); e != nil {
		t.Fatal(e)
	}
	if err != nil {
		t.Fatal(err)
	}
	call(t, url, "POST", "/api/v1/scenes/night/run", "", owner, nil, 500)
	after, _ := call(t, url, "GET", "/api/v1/devices", "", owner, nil, 200)
	checkJSON(t, after, string(before))
}
