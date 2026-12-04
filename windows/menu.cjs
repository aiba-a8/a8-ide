const groups = {
  'A8 IDE': [
    ['about', '关于 A8 IDE'], ['checkForUpdates', '检查更新…']
  ],
  '文件': [
    ['newWindow', '新建窗口'], ['newProject', '新建项目…'], ['openProject', '打开项目文件夹…'],
    ['openResource', '打开文件…', 'Ctrl+O'], ['quickOpen', '快速打开文件…', 'Ctrl+P'],
    ['gitClone', '克隆 Git 仓库…'], ['newFile', '新建文件…', 'Ctrl+N'], ['newFolder', '新建文件夹…'],
    ['save', '保存', 'Ctrl+S'], ['renameFile', '重命名文件…'], ['deleteFile', '移到回收站…'],
    ['closeEditor', '关闭编辑器', 'Ctrl+W'], ['closeAllEditors', '关闭所有编辑器', 'Ctrl+K Ctrl+W'],
    ['reopenEditor', '重新打开关闭的文件', 'Ctrl+Shift+T']
  ],
  '编辑': [
    ['undo', '撤销', 'Ctrl+Z'], ['redo', '重做', 'Ctrl+Y'], ['cut', '剪切', 'Ctrl+X'],
    ['copy', '复制', 'Ctrl+C'], ['paste', '粘贴', 'Ctrl+V'], ['selectAll', '全选', 'Ctrl+A'],
    ['find', '查找', 'Ctrl+F'], ['replace', '替换', 'Ctrl+H'], ['findNext', '查找下一个', 'F3'],
    ['findPrevious', '查找上一个', 'Shift+F3'], ['searchProject', '在项目中查找', 'Ctrl+Shift+F'],
    ['toggleComment', '切换行注释', 'Ctrl+/'], ['indentLines', '增加行缩进', 'Ctrl+]'],
    ['outdentLines', '减少行缩进', 'Ctrl+['], ['selectLine', '选择当前行', 'Ctrl+L']
  ],
  '查看': [
    ['commandPalette', '命令面板…', 'Ctrl+Shift+P / F1'], ['toggleSidebar', '切换侧栏', 'Ctrl+B'],
    ['showFiles', '资源管理器', 'Ctrl+Shift+E'], ['showSourceControl', '源代码管理', 'Ctrl+Shift+G'],
    ['focusChat', '与 AI 对话', 'Ctrl+Shift+I'], ['inlineAI', 'Editor 内 AI 编码', 'Ctrl+I'],
    ['newAISession', '新建 AI 会话'], ['toggleChat', '切换 AI 对话'], ['showPlugins', 'CLI 插件'],
    ['pickChatModel', '选择 AI 模型', 'Ctrl+Alt+.'], ['togglePreview', '切换文件预览'],
    ['toggleMarkdownPreview', '切换 Markdown 预览', 'Ctrl+Shift+V'],
    ['zoomIn', '放大'], ['zoomOut', '缩小'], ['zoomReset', '重置缩放']
  ],
  '转到': [
    ['goBack', '返回上一个位置', 'Alt+Left'], ['goForward', '前进到下一个位置', 'Alt+Right'],
    ['goToDefinition', '转到定义', 'F12'], ['goToLine', '转到行…', 'Ctrl+G'],
    ['nextEditor', '下一个编辑器', 'Ctrl+Tab'], ['previousEditor', '上一个编辑器', 'Ctrl+Shift+Tab']
  ],
  '运行': [['runFile', '运行当前文件']],
  '终端': [
    ['toggleTerminal', '切换终端', 'Ctrl+`'], ['newTerminal', '新建终端', 'Ctrl+Shift+`'],
    ['splitTerminal', '拆分终端', 'Ctrl+Shift+5'], ['maximizeTerminal', '最大化终端'],
    ['clearTerminal', '清屏'], ['killTerminal', '终止当前终端']
  ],
  '窗口': [['minimize', '最小化'], ['fullscreen', '切换全屏']],
  '帮助': [['shortcuts', '键盘快捷键', 'Ctrl+K Ctrl+S']]
};
const commands = Object.entries(groups).flatMap(([group, items]) =>
  items.map(([action, title, shortcut = '']) => ({ action, title, group, shortcut })));

function menuTemplate(invoke) {
  return Object.entries(groups).map(([label, items]) => ({
    label, submenu: items.map(([action, title]) => ({ label: title, click: () => invoke(action) }))
  }));
}

module.exports = { commands, menuTemplate };
