package handlers

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"testing"

	"github.com/atto-sound/user-service/internal/models"
	"github.com/atto-sound/user-service/internal/services"
	"github.com/gofiber/fiber/v2"
)

// Every refusal of POST /users/me/managed-creator carries the status and the
// code the app keys its message on (Dec 2026).
func TestMapManagedCreatorErr(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		code   string
	}{
		{"inmate number taken", services.ErrInmateNumberTaken, fiber.StatusConflict, services.InmateNumberTakenCode},
		{"already added by this account", services.ErrCreatorAlreadyAdded, fiber.StatusConflict, services.CreatorAlreadyAddedCode},
		{"username taken", services.ErrUsernameTaken, fiber.StatusConflict, services.UsernameTakenCode},
		{"email taken", services.ErrCreatorEmailTaken, fiber.StatusConflict, services.CreatorEmailTakenCode},
		{"phone taken", fmt.Errorf("attach: %w", services.ErrCreatorPhoneTaken), fiber.StatusConflict, services.CreatorPhoneTakenCode},
		{"missing fields", services.ErrMissingRequired, fiber.StatusBadRequest, services.MissingRequiredCode},
		{"account gone", services.ErrAccountNotFound, fiber.StatusNotFound, "ACCOUNT_NOT_FOUND"},
		{"unknown", errors.New("pq: connection reset"), fiber.StatusInternalServerError, ""},
	}
	for _, tc := range cases {
		status, body := runMap(t, tc.err)
		if status != tc.status || body.Code != tc.code {
			t.Errorf("%s: got %d %q, want %d %q", tc.name, status, body.Code, tc.status, tc.code)
		}
	}
}

// A 500 never echoes the database's words to the app.
func TestMapManagedCreatorErr_UnknownHidesTheCause(t *testing.T) {
	_, body := runMap(t, errors.New(`pq: duplicate key value "creator_qa_5@managed.atto"`))
	if body.Error != "could not add the creator, try again" {
		t.Fatalf("got %q", body.Error)
	}
}

func runMap(t *testing.T, e error) (int, models.APIResponse) {
	t.Helper()
	app := fiber.New()
	app.Get("/", func(c *fiber.Ctx) error { return mapManagedCreatorErr(c, 7, e) })
	resp, err := app.Test(httptest.NewRequest("GET", "/", nil))
	if err != nil {
		t.Fatal(err)
	}
	var body models.APIResponse
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, body
}
