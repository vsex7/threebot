package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	appName     = "Threebot"
	windowTitle = "Threebot"
	port        = "3780"
)

// ProfileEntry mirrors a UserProfile entry returned by GET /api/profiles.
type ProfileEntry struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	URL      string `json:"url"`
	Archived bool   `json:"archived,omitempty"`
}

// ProfileDirectory mirrors GET /api/profiles.
type ProfileDirectory struct {
	Current string         `json:"current"`
	Entries []ProfileEntry `json:"entries"`
}

// isValidProfileID checks that a profile ID is a single safe DNS/path label:
// lowercase ASCII alphanumeric, '-' or '_', starting with alphanumeric.
func isValidProfileID(id string) bool {
	if len(id) == 0 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return false
		}
		if !isAlphaNum && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

func sanitizeProfileID(id string) string {
	var b strings.Builder
	for i := 0; i < len(id); i++ {
		c := id[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			b.WriteByte(c)
		}
	}
	if b.Len() == 0 {
		return "default"
	}
	return b.String()
}

// validateProfileURL strictly validates raw as http://127.0.0.1:<port> or
// http://<id>.threebot.localhost:<port> (with optional trailing '/').
// It returns the canonical URL (with trailing '/') and the extracted profile ID.
func validateProfileURL(raw string) (canonicalURL string, profileID string, err error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", "", errors.New("profile URL cannot be empty")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", "", fmt.Errorf("invalid profile URL: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "http") {
		return "", "", errors.New("profile URL must use http://")
	}
	if u.User != nil {
		return "", "", errors.New("profile URL must not include credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", "", errors.New("profile URL must not include a query string or fragment")
	}
	if u.Path != "" && u.Path != "/" {
		return "", "", errors.New("profile URL must be an origin without a path")
	}
	portStr := u.Port()
	if portStr == "" {
		return "", "", errors.New("profile URL must include an explicit port")
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 {
		return "", "", fmt.Errorf("invalid profile URL port: %q", portStr)
	}
	host := strings.ToLower(u.Hostname())
	if host == "127.0.0.1" {
		if portStr == port {
			profileID = "personal"
		} else {
			profileID = "personal-" + portStr
		}
	} else if strings.HasSuffix(host, ".threebot.localhost") {
		id := strings.TrimSuffix(host, ".threebot.localhost")
		if !isValidProfileID(id) {
			return "", "", fmt.Errorf("invalid profile ID in host: %q", host)
		}
		profileID = id
	} else {
		return "", "", fmt.Errorf("profile URL host must be 127.0.0.1 or <id>.threebot.localhost, got %q", host)
	}

	return fmt.Sprintf("http://%s:%d/", host, portNum), profileID, nil
}

// extractProfileID validates rawURL and returns the extracted profile ID.
func extractProfileID(rawURL string) (string, error) {
	_, id, err := validateProfileURL(rawURL)
	return id, err
}

// profileDataDir returns the isolated WebView2 / browser user-data directory for a profile.
// When profileID is empty, it returns the default browser directory.
func profileDataDir(home, profileID string) string {
	if strings.TrimSpace(profileID) == "" {
		return filepath.Join(home, "browser")
	}
	return filepath.Join(home, "webview2-"+sanitizeProfileID(profileID))
}

// profileWindowTitle returns the window title for a profile launch.
func profileWindowTitle(profileName, profileID string) string {
	if name := strings.TrimSpace(profileName); name != "" {
		return windowTitle + " — " + name
	}
	if id := strings.TrimSpace(profileID); id != "" {
		return windowTitle + " — " + id
	}
	return windowTitle
}

// fetchProfiles queries GET <gatewayBaseURL>/api/profiles.
// Returns (nil, nil) when the endpoint returns JSON null (Beta profiles disabled).
func fetchProfiles(gatewayBaseURL string, client *http.Client) (*ProfileDirectory, error) {
	if client == nil {
		client = &http.Client{Timeout: 5 * time.Second}
	}
	endpoint := strings.TrimRight(gatewayBaseURL, "/") + "/api/profiles"
	resp, err := client.Get(endpoint)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized {
		return nil, errors.New("Threebot requires sign-in (local password enabled); open Threebot in the app to view profiles")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET %s returned status %d", endpoint, resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(string(body)) == "null" {
		return nil, nil
	}
	var dir ProfileDirectory
	if err := json.Unmarshal(body, &dir); err != nil {
		return nil, fmt.Errorf("invalid /api/profiles JSON: %w", err)
	}
	return &dir, nil
}

// formatProfilesList formats a ProfileDirectory for --list-profiles stdout output.
func formatProfilesList(dir *ProfileDirectory) string {
	if dir == nil || len(dir.Entries) == 0 {
		return "No profiles available (User profiles may be disabled in Settings -> Beta)."
	}
	var lines []string
	for _, entry := range dir.Entries {
		line := fmt.Sprintf("%s (%s): %s", entry.Name, entry.ID, entry.URL)
		if entry.Archived {
			line += " [archived]"
		}
		lines = append(lines, line)
	}
	return strings.Join(lines, "\n")
}
