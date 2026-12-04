// Each CLI adapter owns its command catalog. A8 IDE forwards slash commands to the CLI itself.
window.A8CLIPlugins = [
  {
    id: "codex", name: "Codex", executable: "codex", default: true,
    tagline: "OpenAI 出品的终端 AI 编码助手",
    commands: [
      ["/status", "会话状态、上下文和使用限额"],
      ["/model", "切换模型"], ["/permissions", "调整权限"],
      ["/review", "审查代码变更"], ["/compact", "压缩会话上下文"],
      ["/init", "生成项目说明"], ["/mcp", "查看 MCP 连接"],
      ["/plan", "切换计划模式"]
    ]
  },
  {
    id: "claude", name: "Claude Code", executable: "claude",
    tagline: "Anthropic 出品的终端 AI 编码助手",
    commands: [
      ["/status", "查看当前会话和配置"],
      ["/usage", "查看用量"], ["/model", "切换模型"],
      ["/permissions", "调整权限"], ["/context", "查看上下文占用"],
      ["/compact", "压缩会话上下文"], ["/clear", "开始新会话"],
      ["/diff", "查看代码变更"], ["/mcp", "查看 MCP 连接"],
      ["/help", "查看帮助"]
    ]
  },
  {
    id: "kimi", name: "Kimi Code", executable: "kimi",
    tagline: "Moonshot AI 出品的终端 AI 编码助手",
    commands: [
      ["/usage", "查看用量和额度"],
      ["/status", "查看运行状态和配置"], ["/model", "切换模型"],
      ["/new", "开始新会话"], ["/sessions", "恢复历史会话"],
      ["/compact", "压缩会话上下文"], ["/plan", "切换计划模式"],
      ["/mcp", "查看 MCP 连接"], ["/help", "查看帮助"]
    ]
  },
  {
    id: "opencode", name: "OpenCode", executable: "opencode",
    tagline: "SST 团队出品的开源终端 AI 编码助手",
    commands: [
      ["/new", "开始新会话"], ["/sessions", "恢复历史会话"],
      ["/models", "切换模型"], ["/agents", "切换 Agent"],
      ["/undo", "撤销上一条消息"], ["/redo", "恢复撤销"],
      ["/editor", "用外部编辑器编写提示词"], ["/help", "查看帮助"]
    ]
  },
  {
    id: "qwen", name: "Qwen Code", executable: "qwen",
    tagline: "阿里通义千问出品的终端 AI 编码助手",
    commands: [
      ["/auth", "登录 Qwen 账号"], ["/clear", "清空会话上下文"],
      ["/compress", "压缩会话上下文"], ["/stats", "查看用量统计"],
      ["/model", "切换模型"], ["/mcp", "查看 MCP 连接"],
      ["/memory", "管理记忆"], ["/help", "查看帮助"]
    ]
  },
  {
    id: "kilo", name: "Kilo Code", executable: "kilo",
    tagline: "Kilo 出品的终端 AI 编码助手",
    commands: [
      ["/new", "开始新会话"], ["/sessions", "切换历史会话"],
      ["/models", "切换模型"], ["/agents", "切换 Agent"],
      ["/connect", "接入模型 Provider"], ["/compact", "压缩会话上下文"],
      ["/status", "查看运行状态"], ["/init", "生成 AGENTS.md"],
      ["/review", "审查代码变更"], ["/help", "查看帮助"]
    ]
  },
  {
    id: "qoder", name: "Qoder", executable: "qoder",
    tagline: "阿里巴巴出品的终端 AI 编码助手",
    commands: [
      ["/login", "登录 Qoder 账号"], ["/logout", "退出登录"],
      ["/help", "查看帮助"]
    ]
  }
];
