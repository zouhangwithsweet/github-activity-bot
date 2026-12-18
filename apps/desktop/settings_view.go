package main

import (
	_ "embed"
	"strings"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/plugins/sfsymbols"
	"github.com/egoist/mygo/ui"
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
	{"slack", "Slack", "number", (*settingsWindow).slackFields},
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
	// Use a slightly deeper blue under white button labels than for standalone symbols.
	t := c.Theme().WithAccent(ui.Hex("#0076DF"))
	t.Font, t.Radius = "system-ui", 8
	t.Background, t.Surface = ui.Hex("#FFFFFF"), ui.Hex("#FFFFFF")
	t.Text, t.TextMuted = ui.Hex("#1D1D1F"), ui.Hex("#69696F")
	if t.Dark {
		t.Background, t.Surface = ui.Hex("#1E1E1E"), ui.Hex("#464648")
		t.Text, t.TextMuted = ui.Hex("#F5F5F7"), ui.Hex("#BCBCC0")
		t.Focus = ui.Hex("#54B3FF").Alpha(.75)
		t.Danger = ui.Hex("#FF8078")
	}
	t.SurfaceHover, t.SurfacePressed = t.Surface.Mix(t.Text, .05), t.Surface.Mix(t.Text, .10)
	t.Border = t.Text.Alpha(.13)
	if c.Preferences().HighContrast {
		t.Border, t.TextMuted, t.Focus = t.Text.Alpha(.5), t.Text, t.Accent
	}
	return t
}

func (v *settingsWindow) view(c *ui.Context) {
	t := settingsTheme(c)
	c.SetTheme(t)
	sidebar := t.Background.Mix(t.Text, .06)
	if c.Vibrancy() && !c.Preferences().ReduceTransparency {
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
		ui.Box(c).Width(1).Shrink(0).Background(t.Border)
		for _, section := range settingsSections {
			if section.id == v.tab {
				v.pane(c, section, inset)
				break
			}
		}
	})
}

func (v *settingsWindow) pane(c *ui.Context, section settingsSection, inset float32) {
	top, titleSize, gap := float32(48), float32(28), float32(16)
	if section.id == "runtime" {
		gap = 24
	}
	if _, height := c.Size(); height < compactHeight {
		top, titleSize, gap = 16, 22, 16
	}
	ui.Column(c).Grow(1).MinWidth(0).Background(c.Theme().Background).Children(func() {
		ui.Row(c).Padding(top, inset+c.TitleBar().Right, 18, inset).DragWindow().Shrink(0).Children(func() {
			ui.Text(c, section.label).FontSize(titleSize).FontWeight(700).Role(ui.RoleHeading).Level(1)
		})
		ui.Scroll(c.Key(section.id)).Grow(1).MinHeight(0).FillWidth().Children(func() {
			ui.Column(c).FillWidth().Padding(0, inset, 8).Gap(gap).Children(func() {
				section.fields(v, c)
			})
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
	ui.Sidebar(c.Key("sections"), &v.tab, func() {
		for _, section := range settingsSections {
			item := ui.SidebarItem(c, section.id, nil, section.label).
				Height(34).Padding(0, 8, 0, 36).Radius(9)
			if v.tab == section.id {
				item.Background(t.Text.Alpha(.09)).TextColor(t.Text).FontWeight(600)
			}
			item.Children(func() {
				sfsymbols.Symbol(c, section.symbol).Size(18).Color(tint).Absolute().Left(10).Top(8).AccessHidden(true)
			})
		}
	}).Label("设置分类").Grow(1).Background(ui.Transparent).Padding(0, 10).Gap(2)
	ui.Box(c).Height(1).Background(t.Text.Alpha(.09))
	ui.Row(c).AlignItems(ui.Center).Gap(6).Padding(12, 10).Shrink(0).Children(func() {
		ui.Image(c, botAvatar).Size(36, 36).Shrink(0).AccessHidden(true)
		ui.Column(c).Grow(1).MinWidth(0).Gap(2).Children(func() {
			if width > 160 {
				ui.Text(c, appName).FontSize(12).FontWeight(600).SingleLine()
			}
			ui.Text(c, v.status).SingleLine().FontSize(12).TextColor(t.TextMuted).Tooltip(v.status)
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
		ui.PrimaryButton(c.Key("save"), "保存设置").Height(30).Padding(0, 18).Radius(15).Shrink(0).
			FontWeight(600).KeyShortcuts(ui.Cmd, ui.KeyS).Tooltip("保存设置 (⌘S)").Disabled(v.busy).OnClick(v.save)
	})
}

func settingsGroup(c *ui.Context, title string, fields func()) {
	t := c.Theme()
	ui.Column(c.Key(title)).FillWidth().Gap(8).Children(func() {
		ui.Text(c, title).FontSize(15).FontWeight(600).Role(ui.RoleHeading).Level(2)
		ui.Column(c).Padding(0, 14).Background(t.Background.Mix(t.Text, .045)).Radius(12).Children(func() {
			ui.Column(c).Gap(1).Dividers(.5, t.Border).Children(fields)
		})
	})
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
	ui.Row(c.Key(label)).Padding(padding, 0).Gap(12).AlignItems(ui.Center).Children(func() {
		if width >= compactWidth {
			sfsymbols.Symbol(c, symbol).Size(20).Color(t.TextMuted).AccessHidden(true)
		}
		ui.Column(c).MinWidth(0).Grow(1).Gap(2).Children(func() {
			caption := ui.Text(c, label).FontWeight(500)
			ui.Box(c).Height(22).Children(func() {
				input := ui.TextInputBase(c, value).Fill().LabelledBy(caption).FontSize(12).
					Placeholder(placeholder).Radius(4)
				if input.Focused() {
					input.Background(t.Surface).Border(1, t.Accent).Padding(0, 4)
				} else if input.Hovered() {
					input.Background(t.Surface).Border(.5, t.Border)
				}
				if !input.Focused() && *value != "" {
					// Keep the full value in the editor. At rest, show both the root and the file name.
					input.TextColor(ui.Transparent).Tooltip(*value)
					ui.Text(c, *value).SingleLine().TruncateMiddle().Absolute().Left(0).Right(0).
						FixedLineHeight(22).FontSize(12).TextColor(t.TextMuted).PassThrough().AccessHidden(true)
				}
			})
		})
		settingsButton(c, "选择…").Label("选择" + label).Disabled(v.busy).OnClick(func() {
			v.choosePath(label, value, directory)
		})
	})
}

func settingsButton(c *ui.Context, label string) ui.Element {
	return ui.Button(c, label).Height(26).Padding(0, 12).Radius(13).FontSize(12).Shrink(0).
		Border(.5, c.Theme().Border).Shadow(0, 1, 2, 0, ui.RGBA(0, 0, 0, .08))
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

func (v *settingsWindow) slackFields(c *ui.Context) {
	settingsGroup(c, "Socket Mode", func() {
		v.secret(c, "App Token", "SLACK_APP_TOKEN")
		v.secret(c, "Bot Token", "SLACK_BOT_TOKEN")
	})
	settingsGroup(c, "接收范围", func() {
		settingField(c, "本人成员 ID", &v.config.SlackOwnerUserID, "U… 或 W…")
		settingField(c, "频道 ID", &v.config.SlackChannelID, "可选，留空默认只收私聊")
	})
	ui.Row(c).Gap(10).AlignItems(ui.Center).Children(func() {
		settingsButton(c, "创建 Slack 应用 ↗").Label("创建 Slack 应用").OnClick(v.createSlackApp)
		ui.Text(c, "App Token 需勾选 connections:write。").FontSize(12).TextColor(c.Theme().TextMuted).MinWidth(0).Grow(1)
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
		settingChoice(c, "合并方式", &v.mergeMethod, []string{inheritSetting, "squash", "merge", "rebase"})
	})
	inheritNote(c)
}

func (v *settingsWindow) alertFields(c *ui.Context) {
	settingsGroup(c, "GitHub 轮询", func() {
		settingChoice(c, "主动提醒", &v.alerts, []string{inheritSetting, "开启", "关闭"})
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

func settingRow(c *ui.Context, label string, controls func(ui.Element)) {
	row := ui.Row(c.Key(label)).Gap(12).Padding(7, 0).AlignItems(ui.Center)
	if width, _ := c.Size(); width < compactWidth {
		row.Column().AlignItems(ui.Stretch).Gap(6)
	}
	row.Children(func() {
		caption := ui.Text(c, label).MinWidth(108).Shrink(0)
		ui.Row(c).MinWidth(0).Grow(1).Gap(8).AlignItems(ui.Center).Justify(ui.End).Children(func() {
			controls(caption)
		})
	})
}

func settingsInput(c *ui.Context, caption ui.Element, value *string, placeholder string) ui.Element {
	return ui.TextInput(c, value).LabelledBy(caption).Placeholder(placeholder).
		Grow(1).MinWidth(0).Height(26).Padding(0, 8).Border(.5, c.Theme().Border).Radius(6)
}

func settingField(c *ui.Context, label string, value *string, placeholder string) {
	settingRow(c, label, func(caption ui.Element) {
		settingsInput(c, caption, value, placeholder)
	})
}

func settingChoice(c *ui.Context, label string, value *string, options []string) {
	settingRow(c, label, func(caption ui.Element) {
		choice := ui.Select(c, value, options).LabelledBy(caption).Height(26).MinWidth(116).Padding(0, 10).Border(.5, c.Theme().Border)
		if width, _ := c.Size(); width < compactWidth {
			choice.Grow(1)
		}
	})
}

func (v *settingsWindow) secret(c *ui.Context, label, key string) {
	value := v.drafts[key]
	placeholder := "仅存入钥匙串"
	if v.loading {
		placeholder = "正在读取钥匙串…"
	} else if v.stored[key] {
		placeholder = "已存入钥匙串"
	}
	settingRow(c, label, func(caption ui.Element) {
		settingsInput(c, caption, value, placeholder).Password().Disabled(v.busy || v.loading)
		settingsButton(c, "存入").Label("存入" + label).Disabled(v.busy || v.loading || strings.TrimSpace(*value) == "").
			OnClick(func() { v.changeSecret(key, false) })
		if v.stored[key] {
			settingsButton(c, "移除").Label("移除" + label).Disabled(v.busy).TextColor(c.Theme().Danger).
				OnClick(func() { v.changeSecret(key, true) })
		}
	})
}
