package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"

	"github-activity-bot/desktop/internal/settings"
	"github.com/egoist/mygo"
)

const inheritSetting = "继承配置"

type settingsWindow struct {
	store  *settings.Store
	window *mygo.Window
	config settings.Config
	tab    string
	status string

	alerts      string
	mergeMethod string
	drafts      map[string]*string
	stored      map[string]bool
	loading     bool
	busy        bool
	message     string
	failed      bool
}

func (a *desktopApp) showSettings() {
	if a.panel != nil {
		a.panel.window.Show()
		a.panel.window.Focus()
		return
	}
	model := newSettingsWindow(a.controller.store)
	model.status = a.lastView.state
	model.window = mygo.NewWindow(model.options())
	a.panel = model
	model.window.OnClosed(func() {
		for _, value := range model.drafts {
			*value = ""
		}
		a.panel = nil
	})
	model.window.Focus()
	model.updateKeychain()
}

func newSettingsWindow(store *settings.Store) *settingsWindow {
	v := &settingsWindow{
		store: store, tab: settingsSections[0].id, alerts: inheritSetting, mergeMethod: inheritSetting,
		drafts: make(map[string]*string), loading: true,
	}
	config, err := store.Load()
	v.config = config
	if err != nil {
		v.message, v.failed = err.Error(), true
	}
	if v.config.WorkspacePath == "" {
		v.config.WorkspacePath = suggestWorkspace()
	}
	if v.config.NodePath == "" {
		v.config.NodePath = suggestNode()
	}
	switch v.config.Alerts {
	case settings.AlertsOn:
		v.alerts = "开启"
	case settings.AlertsOff:
		v.alerts = "关闭"
	}
	if v.config.MergeMethod != "" {
		v.mergeMethod = v.config.MergeMethod
	}
	for _, key := range settings.SecretKeys() {
		v.drafts[key] = new(string)
	}
	return v
}

func suggestWorkspace() string {
	directory, _ := os.Getwd()
	executable, _ := os.Executable()
	for _, root := range []string{directory, filepath.Dir(executable)} {
		var legacy string
		for path := root; filepath.IsAbs(path); path = filepath.Dir(path) {
			if entrypoint, err := settings.BotEntrypoint(path); err == nil {
				app := filepath.Join(path, filepath.Dir(filepath.Dir(entrypoint)))
				if _, err := os.Stat(filepath.Join(app, "package.json")); err == nil {
					if entrypoint != "src/lark.ts" {
						return path
					}
					if legacy == "" {
						legacy = path
					}
				}
			}
			if path == filepath.Dir(path) {
				break
			}
		}
		if legacy != "" {
			return legacy
		}
	}
	return ""
}

func suggestNode() string {
	if path, err := exec.LookPath("node"); err == nil && filepath.IsAbs(path) {
		return path
	}
	for _, path := range []string{"/opt/homebrew/bin/node", "/usr/local/bin/node"} {
		if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0o111 != 0 {
			return path
		}
	}
	return ""
}

func (v *settingsWindow) choosePath(label string, value *string, directory bool) {
	go func() {
		paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
			Parent: v.window, Title: label, Directory: directory, ShowHiddenFiles: true,
		})
		mygo.RunOnMain(func() {
			if len(paths) != 0 {
				*value = paths[0]
			}
			v.report("", err)
		})
	}()
}

func (v *settingsWindow) save() {
	if v.busy {
		return
	}
	config := v.config
	switch v.alerts {
	case "开启":
		config.Alerts = settings.AlertsOn
	case "关闭":
		config.Alerts = settings.AlertsOff
	default:
		config.Alerts = settings.AlertsInherit
	}
	config.MergeMethod = v.mergeMethod
	if config.MergeMethod == inheritSetting {
		config.MergeMethod = ""
	}
	v.busy = true
	go func() {
		err := v.store.Save(config)
		mygo.RunOnMain(func() {
			v.busy = false
			v.report("已保存。下次启动或重启时生效。", err)
		})
	}()
}

func (v *settingsWindow) updateKeychain() {
	go func() {
		status, err := v.store.SecretStatus()
		mygo.RunOnMain(func() {
			v.loading = false
			v.stored = status
			if err != nil {
				v.report("", err)
			} else {
				v.window.Invalidate()
			}
		})
	}()
}

func (v *settingsWindow) changeSecret(key string, remove bool) {
	value := *v.drafts[key]
	v.busy = true
	go func() {
		msg := "已存入钥匙串。下次启动或重启时生效。"
		var err error
		if remove {
			msg = "已从钥匙串移除。下次启动时沿用其他配置。"
			err = v.store.DeleteSecret(key)
		} else {
			err = v.store.SetSecret(key, value)
		}
		mygo.RunOnMain(func() {
			v.busy = false
			if err == nil {
				*v.drafts[key] = ""
				if v.stored == nil {
					v.stored = make(map[string]bool)
				}
				v.stored[key] = !remove
			}
			v.report(msg, err)
		})
	}()
}

func (v *settingsWindow) report(message string, err error) {
	v.failed = err != nil
	v.message = message
	if v.failed {
		v.message = err.Error()
	}
	v.window.Invalidate()
}

func slackAppURL(workspace string) (string, error) {
	data, err := os.ReadFile(filepath.Join(workspace, "slack-manifest.json"))
	var manifest bytes.Buffer
	if err != nil || json.Compact(&manifest, data) != nil {
		return "", errors.New("无法读取 slack-manifest.json，请检查仓库根目录。")
	}
	return "https://api.slack.com/apps?new_app=1&manifest_json=" + url.QueryEscape(manifest.String()), nil
}

func (v *settingsWindow) createSlackApp() {
	link, err := slackAppURL(v.config.WorkspacePath)
	if err == nil {
		err = mygo.Shell.OpenExternal(link)
	}
	v.report("安装应用后，分别存入 xapp- 和 xoxb- 开头的令牌。", err)
}
