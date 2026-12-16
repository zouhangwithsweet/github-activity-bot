package main

import (
	_ "embed"
	"strings"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/glass"
	"github.com/egoist/mygo/plugins/sfsymbols"
	"github.com/egoist/mygo/ui"
	"github.com/yldm-tech/mygo-breeze-ui/ui/breeze"
)

//go:embed resources/avatar.png
var avatarPNG []byte

var botAvatar, _ = ui.DecodeBitmap(avatarPNG)

const (
	compactWidth  = 640
	compactHeight = 500
)

type settingsSection struct {
	id, label, symbol string
	fields            func(*settingsWindow, *ui.Context)
}

var settingsSections = []settingsSection{
	{"runtime", "运行环境", "terminal", (*settingsWindow).runtimeFields},
	{"lark", "飞书", "paperplane", (*settingsWindow).larkFields},
	{"github", "GitHub", "arrow.triangle.branch", (*settingsWindow).githubFields},
	{"alerts", "提醒", "bell", (*settingsWindow).alertFields},
}

func (v *settingsWindow) options() mygo.WindowOptions {
	return mygo.WindowOptions{
		Title: appName + " 设置", StateKey: "settings",
		Width: 760, Height: 560,
		MinWidth: 440, MinHeight: 410,
		TitleBarStyle: mygo.TitleBarHiddenInset, TitleBarHeight: 52,
		Vibrancy: mygo.VibrancySidebar,
		Content:  ui.View(v.view),
	}
}

func settingsTheme(c *ui.Context) *ui.Theme {
	t := breeze.ThemeOf(c, breeze.PlatformOf(c), c.Theme().Dark, ui.Hex("#0076DF"))
	t.Font = "system-ui"
	// Keep the small path labels and placeholder text legible on grouped rows.
	t.TextMuted = ui.Hex("#69696F")
	if t.Dark {
		t.TextMuted = ui.Hex("#BCBCC0")
		t.Danger = ui.Hex("#FF8078")
	}
	if c.Preferences().HighContrast {
		t.TextMuted, t.Focus = t.Text, t.Accent
	}
	return t
}

func useGlass(c *ui.Context) bool {
	prefs := c.Preferences()
	return !prefs.ReduceTransparency && !prefs.HighContrast
}

func (v *settingsWindow) view(c *ui.Context) {
	t := settingsTheme(c)
	c.SetTheme(t)
	sidebar := t.Background.Mix(t.Text, .06)
	if c.Vibrancy() && useGlass(c) {
		c.Root().Background(ui.Transparent)
		sidebar = ui.Transparent
	}
	width, _ := c.Size()
	sideWidth, inset := float32(188), float32(32)
	if width < compactWidth {
		sideWidth, inset = 132, 16
	}
	c.OnWindowShortcut(ui.Cmd, ui.KeyS, v.save)
	ui.Row(c).Fill().AlignItems(ui.Stretch).Children(func() {
		ui.Column(c).Width(sideWidth).Shrink(0).Background(sidebar).Children(func() {
			v.sidebar(c, sideWidth)
		})
		ui.Box(c).Width(1).Shrink(0).Background(t.Text.Alpha(.1))
		for _, section := range settingsSections {
			if section.id == v.tab {
				v.pane(c, section, inset)
				break
			}
		}
	})
}

func (v *settingsWindow) pane(c *ui.Context, section settingsSection, inset float32) {
	top, titleSize, gap := float32(36), float32(26), float32(16)
	if section.id == "runtime" {
		gap = 24
	}
	if _, height := c.Size(); height < compactHeight {
		top, titleSize, gap = 16, 22, 16
	}
	ui.Column(c).Grow(1).MinWidth(0).Background(c.Theme().Background).Children(func() {
		ui.Row(c).Padding(top, inset+c.TitleBar().Right, 10, inset).DragWindow().Shrink(0).Children(func() {
			ui.Text(c, section.label).FontSize(titleSize).FontWeight(700).Role(ui.RoleHeading).Level(1)
		})
		ui.Box(c).Grow(1).MinHeight(0).FillWidth().Children(func() {
			const edge = 12
			ui.Scroll(c.Key(section.id)).Fill().Children(func() {
				ui.Column(c).FillWidth().Padding(edge, inset).Gap(gap).Children(func() {
					section.fields(v, c)
				})
			})
			// Fade only the edges of the scrolling viewport. The padding keeps
			// the first and last controls fully visible at the ends of the list.
			if useGlass(c) {
				ui.Box(c).Absolute().Left(0).Right(0).Top(0).Height(edge).PassThrough().Material(glass.ScrollEdge{})
				ui.Box(c).Absolute().Left(0).Right(0).Bottom(0).Height(edge).PassThrough().Material(glass.ScrollEdge{Bottom: true})
			}
		})
		v.footer(c, inset)
	})
}

func (v *settingsWindow) sidebar(c *ui.Context, width float32) {
	t := c.Theme()
	tint := ui.Hex("#007AFF")
	if t.Dark {
		tint = ui.Hex("#54B3FF")
	}
	if !c.WindowActive() {
		tint = t.TextMuted
	}
	ui.Box(c).Height(max(52, c.TitleBar().Bottom+12)).Shrink(0).DragWindow()
	breeze.Sidebar(c.Key("sections"), &v.tab, func() {
		for _, section := range settingsSections {
			item := breeze.SidebarItem(c, section.id, nil, section.label).PaddingStart(36)
			if v.tab == section.id {
				item.Background(t.Text.Alpha(.08)).TextColor(t.Text)
			}
			item.Children(func() {
				sfsymbols.Symbol(c, section.symbol).Size(16).Color(tint).Absolute().Left(10).Top(8).AccessHidden(true)
			})
		}
	}).Label("设置分类").Grow(1).Background(ui.Transparent).Padding(0, 10)
	ui.Box(c).Height(1).Background(t.Text.Alpha(.09))
	ui.Row(c).AlignItems(ui.Center).Gap(6).Padding(12, 10).Shrink(0).Children(func() {
		ui.Image(c, botAvatar).Size(36, 36).Shrink(0).AccessHidden(true)
		ui.Column(c).Grow(1).MinWidth(0).Gap(2).Children(func() {
			status := v.status
			if width > 160 {
				ui.Text(c, appName).FontSize(12).FontWeight(600).SingleLine()
				status = strings.TrimPrefix(status, "Bot ")
			} else {
				status, _, _ = strings.Cut(status, " · ")
			}
			ui.Text(c, status).MaxLines(2).FontSize(12).TextColor(t.TextMuted).Tooltip(v.status)
		})
	})
}

func (v *settingsWindow) footer(c *ui.Context, inset float32) {
	t := c.Theme()
	message, color, role := v.message, t.TextMuted, ui.RoleStatus
	if message == "" {
		message = "下次启动或重启 Bot 时生效"
	}
	if v.failed {
		color, role = t.Danger, ui.RoleAlert
	}
	ui.Row(c).Padding(12, inset, 20).Gap(12).Shrink(0).AlignItems(ui.Center).Children(func() {
		ui.Text(c, message).Grow(1).MinWidth(0).FontSize(12).TextColor(color).Role(role).MaxLines(3).Tooltip(message)
		save := breeze.PrimaryButton(c.Key("save"), "保存设置").Height(28).PaddingX(16).Shrink(0).
			KeyShortcuts(ui.Cmd, ui.KeyS).Tooltip("保存设置 (⌘S)").Disabled(v.busy).OnClick(v.save)
		if useGlass(c) {
			tint := t.Accent
			if !t.Dark {
				// The white pane lightens the glass behind the button label.
				tint = t.AccentPressed
			}
			save.Material(glass.Glass{Tint: tint, Interactive: !v.busy && !c.Preferences().ReduceMotion})
		}
	})
}

func settingsGroup(c *ui.Context, title string, fields func()) {
	breeze.PreferencesGroup(c.Key(title), title, "", nil, fields)
}

func (v *settingsWindow) runtimeFields(c *ui.Context) {
	settingsGroup(c, "启动配置", func() {
		v.pathField(c, "仓库根目录", "folder", &v.config.WorkspacePath, "选择包含 apps/bot 的目录", true)
		v.pathField(c, "Node 可执行文件", "terminal", &v.config.NodePath, "选择 Node 路径", false)
	})
	settingsGroup(c, "可选路径", func() {
		v.pathField(c, "Codex 可执行文件", "chevron.left.forwardslash.chevron.right", &v.config.CodexPath, "沿用现有配置", false)
		v.pathField(c, "Bot 数据目录", "externaldrive", &v.config.StatePath, "沿用现有数据目录", true)
	})
}

func (v *settingsWindow) pathField(c *ui.Context, label, symbol string, value *string, placeholder string, directory bool) {
	t := c.Theme()
	width, height := c.Size()
	padding := float32(14)
	if height < compactHeight {
		padding = 6
	}
	breeze.ContentRow(c.Key(label), "", func() {
		ui.Row(c).Gap(12).AlignItems(ui.Center).Children(func() {
			if width >= compactWidth {
				sfsymbols.Symbol(c, symbol).Size(18).Color(t.TextMuted).AccessHidden(true)
			}
			ui.Column(c).MinWidth(0).Grow(1).Gap(2).Children(func() {
				caption := ui.Text(c, label).FontWeight(500)
				ui.Box(c).Height(22).Children(func() {
					input := ui.TextInputBase(c, value).Fill().LabelledBy(caption).FontSize(12).
						Placeholder(placeholder).Radius(4)
					if input.Focused() {
						input.Background(t.Background).Border(1, t.Accent).Padding(0, 4)
					} else if input.Hovered() {
						input.Background(t.Background).Border(1, t.Border)
					}
					if !input.Focused() && *value != "" {
						// Keep the full path editable while showing both ends at rest.
						input.TextColor(ui.Transparent).Tooltip(*value)
						ui.Text(c, *value).SingleLine().TruncateMiddle().Absolute().Left(0).Right(0).
							FixedLineHeight(22).FontSize(12).TextColor(t.TextMuted).PassThrough().AccessHidden(true)
					}
				})
			})
			breeze.Button(c, "选择…").Shrink(0).Label("选择" + label).Disabled(v.busy).OnClick(func() {
				v.choosePath(label, value, directory)
			})
		})
	}).PaddingY(padding)
}

func (v *settingsWindow) larkFields(c *ui.Context) {
	settingsGroup(c, "飞书应用", func() {
		settingField(c, "App ID", &v.config.AppID, "cli_…")
		v.secret(c, "App Secret", "LARK_APP_SECRET")
	})
	settingsGroup(c, "接收范围", func() {
		settingField(c, "本人 Open ID", &v.config.OwnerOpenID, "ou_…")
		settingField(c, "测试群 Chat ID", &v.config.TestGroupChatID, "可选，oc_…")
	})
	inheritNote(c)
}

func (v *settingsWindow) githubFields(c *ui.Context) {
	settingsGroup(c, "查询", func() {
		v.secret(c, "GitHub 读取令牌", "GH_TOKEN")
		v.secret(c, "组织读取令牌", "GH_ORG_TOKEN")
		settingField(c, "查询仓库", &v.config.ExpectedRepos, "owner/repo，以逗号分隔")
	})
	settingsGroup(c, "合并", func() {
		v.secret(c, "GitHub 合并令牌", "GH_MERGE_TOKEN")
		settingField(c, "允许合并的仓库", &v.config.MergeAllowedRepos, "owner/repo，以逗号分隔")
		breeze.ComboRow(c, "合并方式", "", &v.mergeMethod, []string{inheritSetting, "squash", "merge", "rebase"})
	})
	inheritNote(c)
}

func (v *settingsWindow) alertFields(c *ui.Context) {
	settingsGroup(c, "GitHub 轮询", func() {
		breeze.ComboRow(c, "主动提醒", "", &v.alerts, []string{inheritSetting, "开启", "关闭"})
		settingField(c, "轮询间隔（秒）", &v.config.PollSeconds, "默认 120")
		settingField(c, "跟踪 PR", &v.config.TrackedPRs, "owner/repo#123，以逗号分隔")
		v.secret(c, "个人通知令牌", "GH_NOTIFICATIONS_TOKEN")
	})
	settingsGroup(c, "Webhook", func() {
		settingField(c, "Webhook 仓库", &v.config.WebhookRepository, "可选，owner/repo")
		settingField(c, "Webhook 端口", &v.config.WebhookPort, "默认 8787")
		v.secret(c, "Webhook Secret", "GH_WEBHOOK_SECRET")
	})
	inheritNote(c)
}

func inheritNote(c *ui.Context) {
	ui.Text(c, "留空时沿用环境变量或仓库根目录的 .env 配置。").FontSize(12).TextColor(c.Theme().TextMuted)
}

// EntryRow has no placeholder. Keep the same trailing alignment while
// explaining inherited defaults whenever a setting is empty.
func settingField(c *ui.Context, label string, value *string, placeholder string) {
	breeze.ContentRow(c.Key(label), "", func() {
		ui.Row(c).Gap(8).AlignItems(ui.Center).Children(func() {
			caption := ui.Text(c, label).Shrink(0)
			input := ui.TextInputBase(c, value).LabelledBy(caption).Placeholder(placeholder).
				PlaceholderColor(c.Theme().TextMuted).TextAlign(ui.End).Grow(1).MinWidth(0).Height(24).Radius(4)
			if input.Hovered() || input.Focused() {
				input.Background(c.Theme().Background).FocusRing(true)
			}
		})
	}).PaddingY(7)
}

func (v *settingsWindow) secret(c *ui.Context, label, key string) {
	value := v.drafts[key]
	placeholder := "仅存入钥匙串"
	if v.loading {
		placeholder = "正在读取钥匙串…"
	} else if v.stored[key] {
		placeholder = "已存入钥匙串"
	}
	breeze.ContentRow(c.Key(key), "", func() {
		row := ui.Row(c).Gap(12).AlignItems(ui.Center)
		if width, _ := c.Size(); width < compactWidth {
			row.Column().AlignItems(ui.Stretch).Gap(6)
		}
		row.Children(func() {
			caption := ui.Text(c, label).MinWidth(108).Shrink(0)
			ui.Row(c).MinWidth(0).Grow(1).Gap(8).AlignItems(ui.Center).Children(func() {
				breeze.TextInput(c, value).LabelledBy(caption).Placeholder(placeholder).Password().
					Grow(1).MinWidth(0).Disabled(v.busy || v.loading)
				breeze.Button(c, "存入").Label("存入" + label).Shrink(0).
					Disabled(v.busy || v.loading || strings.TrimSpace(*value) == "").
					OnClick(func() { v.changeSecret(key, false) })
				if v.stored[key] {
					breeze.Button(c, "移除").Label("移除" + label).Shrink(0).Disabled(v.busy).
						OnClick(func() { v.changeSecret(key, true) })
				}
			})
		})
	}).PaddingY(7)
}
