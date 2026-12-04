const A8FileIcons = (() => {
  const manifest = A8MaterialFileIconTheme;
  const associations = ["fileNames", "fileExtensions", "languageIds", "folderNames", "folderNamesExpanded"];
  const light = { ...manifest, ...manifest.light };
  for (const key of associations) light[key] = { ...manifest[key], ...manifest.light?.[key] };

  function lookup(table, key) {
    return table && Object.hasOwn(table, key) ? table[key] : undefined;
  }

  function render(icon, className) {
    const asset = lookup(manifest.assets, icon);
    return asset ? '<img class="' + className + '" src="vendor/material-file-icons/icons/' +
      asset + '" alt="" draggable="false">' : "";
  }

  function file(path) {
    const theme = document.documentElement.dataset.theme === "light" ? light : manifest;
    const parts = path.toLowerCase().split("/");
    const name = parts.at(-1);
    const parent = parts.at(-2);
    let icon = (parent && lookup(theme.fileNames, parent + "/" + name)) || lookup(theme.fileNames, name);
    if (!icon) {
      const extensions = [];
      for (let dot = name.indexOf("."); dot >= 0; dot = name.indexOf(".", dot + 1)) {
        if (dot < name.length - 1) extensions.push(name.slice(dot + 1));
      }
      if (parent) icon = extensions.map(extension => lookup(theme.fileExtensions, parent + "/" + extension)).find(Boolean);
      icon ||= extensions.map(extension => lookup(theme.fileExtensions, extension)).find(Boolean);
    }
    if (!icon) {
      const language = A8Languages.detect(path).id;
      icon = lookup(theme.languageIds, language === "shell" ? "shellscript" : language);
    }
    return render(icon || theme.file, "file-glyph");
  }

  function folder(path, expanded) {
    const theme = document.documentElement.dataset.theme === "light" ? light : manifest;
    const parts = path.toLowerCase().split("/");
    const name = parts.at(-1);
    const parent = parts.at(-2);
    const table = expanded ? theme.folderNamesExpanded : theme.folderNames;
    const icon = (parent && lookup(table, parent + "/" + name)) || lookup(table, name);
    return render(icon || (expanded ? theme.folderExpanded : theme.folder), "folder-glyph");
  }

  return { file, folder };
})();
