package main

import (
	"encoding/json"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github-activity-bot/desktop/internal/settings"
	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

func settingsPreview(t *testing.T) (*settingsWindow, *ui.Tester) {
	t.Helper()
	v := newSettingsWindow(settings.NewStore(filepath.Join(t.TempDir(), "settings.json"), nil))
	v.config.NodePath = "/Users/test/" + strings.Repeat("long-directory/", 8) + "bin/node"
	v.status = "Bot 未启动"
	v.loading = false
	v.stored = map[string]bool{"GH_TOKEN": true}
	opts := v.options()
	return v, ui.NewTester(v.view, opts.Width, opts.Height)
}

func TestSettingsSections(t *testing.T) {
	v, tt := settingsPreview(t)
	opts := v.options()
	if opts.StateKey != "settings" {
		t.Fatal("settings must reuse the same window state across launches")
	}
	if opts.TitleBarStyle != mygo.TitleBarHiddenInset || opts.HideWindowButtons || opts.Vibrancy != mygo.VibrancySidebar {
		t.Fatal("settings should keep system controls over a translucent sidebar")
	}
	for _, section := range settingsSections {
		if err := tt.Click(section.label); err != nil {
			t.Fatal(err)
		}
		if _, ok := tt.AccessByRole(ui.RoleHeading, section.label); !ok || v.tab != section.id {
			t.Fatalf("missing heading for %s", section.id)
		}
		save, ok := tt.AccessByRole(ui.RoleButton, "保存设置")
		if !ok || save.Offscreen || save.KeyShortcuts == "" {
			t.Fatalf("missing save action on %s", section.id)
		}
		for _, a := range tt.AccessAll() {
			if a.Role == ui.RoleTextField && (a.Name == "" || a.Offscreen || a.Bounds.Y+a.Bounds.H > save.Bounds.Y) {
				t.Errorf("field not labelled or outside the default pane on %s: %+v", section.id, a)
			}
		}
	}
}

func TestSettingsPathEditingAtMinimumSize(t *testing.T) {
	v, tt := settingsPreview(t)
	opts := v.options()
	tt.SetSize(opts.MinWidth, opts.MinHeight)
	tt.SetDark(true)
	field, ok := tt.AccessByRole(ui.RoleTextField, "Node 可执行文件")
	if !ok || field.Value != v.config.NodePath {
		t.Fatal("the compact path must keep the full editable value")
	}
	box := field.Bounds
	tt.ClickAt(box.X+box.W/2, box.Y+box.H/2)
	tt.Key(ui.Cmd, ui.KeyA)
	tt.Type("/usr/local/bin/node")
	if v.config.NodePath != "/usr/local/bin/node" {
		t.Fatalf("path could not be edited: %s", v.config.NodePath)
	}
	if err := tt.Click("飞书"); err != nil {
		t.Fatal(err)
	}
	tt.Key(0, ui.KeyDown)
	if v.tab != "slack" {
		t.Fatal("keyboard navigation did not reach Slack")
	}
	tt.Key(0, ui.KeyDown)
	if v.tab != "github" {
		t.Fatal("keyboard navigation did not reach GitHub")
	}
	if err := tt.Click("运行环境"); err != nil {
		t.Fatal(err)
	}
	if field, ok := tt.AccessByRole(ui.RoleTextField, "Node 可执行文件"); !ok || field.Value != v.config.NodePath {
		t.Fatal("path did not survive navigation")
	}
}

func TestSettingsCredentialControls(t *testing.T) {
	v, tt := settingsPreview(t)
	if err := tt.Click("GitHub"); err != nil {
		t.Fatal(err)
	}
	field, ok := tt.AccessByRole(ui.RoleTextField, "GitHub 读取令牌")
	if !ok || !field.Password {
		t.Fatal("token field should be labelled and masked")
	}
	if b, ok := tt.AccessByRole(ui.RoleButton, "存入GitHub 读取令牌"); !ok || !b.Disabled {
		t.Fatal("empty credentials cannot be stored")
	}
	tt.ClickAt(field.Bounds.X+10, field.Bounds.Y+10)
	tt.Type("draft-only")
	if *v.drafts["GH_TOKEN"] != "draft-only" || tt.HasText("draft-only") {
		t.Fatal("token should be kept as a masked draft")
	}
	if b, ok := tt.AccessByRole(ui.RoleButton, "存入GitHub 读取令牌"); !ok || b.Disabled {
		t.Fatal("a non-empty draft should enable the keychain action")
	}
}

func TestSlackSetup(t *testing.T) {
	v, tt := settingsPreview(t)
	if err := tt.Click("Slack"); err != nil {
		t.Fatal(err)
	}
	for _, label := range []string{"App Token", "Bot Token"} {
		if field, ok := tt.AccessByRole(ui.RoleTextField, label); !ok || !field.Password {
			t.Fatalf("missing masked field %s", label)
		}
	}
	if button, ok := tt.AccessByRole(ui.RoleButton, "创建 Slack 应用"); !ok || button.Offscreen {
		t.Fatal("missing Slack setup action")
	}
	*v.drafts["SLACK_APP_TOKEN"] = "draft-must-remain-private"
	link, err := slackAppURL("../..")
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(link)
	if err != nil || parsed.Host != "api.slack.com" || parsed.Query().Get("new_app") != "1" ||
		!json.Valid([]byte(parsed.Query().Get("manifest_json"))) || strings.Contains(link, "draft-must-remain-private") {
		t.Fatal("Slack setup must only include the checked-in manifest")
	}
}
