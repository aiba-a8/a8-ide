// Small, offline language registry for the editor. It colors source text; it does not execute it.
const A8Languages = (() => {
  const words = value => new Set(value.split(/\s+/));
  const definitions = {
    python: {
      label: "Python", indent: 4, comments: "hash", tripleStrings: true,
      keywords: words("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda nonlocal not or pass raise return True try while with yield None match case"),
      builtins: words("print len range enumerate zip str int float bool list dict set tuple open type isinstance super self cls"),
    },
    go: {
      label: "Go", indent: 4, comments: "slash", backticks: true,
      keywords: words("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var"),
      builtins: words("append cap close copy delete len make new panic print println recover true false nil iota"),
      types: words("bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr"),
    },
    javascript: {
      label: "JavaScript / Node.js", indent: 2, comments: "slash", backticks: true,
      keywords: words("async await break case catch class const continue debugger default delete do else export extends finally for from function if import in instanceof let new of return static super switch this throw try typeof var void while yield"),
      builtins: words("console process require module exports __dirname __filename globalThis window document Promise Array Object String Number Boolean JSON Math Date Map Set undefined null true false NaN"),
    },
    typescript: {
      label: "TypeScript", indent: 2, comments: "slash", backticks: true,
      keywords: words("abstract as async await break case catch class const constructor continue declare default delete do else enum export extends finally for from function if implements import in infer interface keyof let namespace new of override private protected public readonly return satisfies static super switch this throw try type typeof var void while yield"),
      builtins: words("console process require module exports Promise Array Object String Number Boolean JSON Math undefined null true false"),
      types: words("any bigint boolean never number object string symbol unknown void"),
    },
    swift: {
      label: "Swift", indent: 4, comments: "slash",
      keywords: words("actor as associatedtype async await break case catch class continue default defer do else enum extension fallthrough false fileprivate for func guard if import in init inout internal is let nil open operator private protocol public repeat rethrows return self static struct subscript super switch throw throws true try typealias var where while"),
      types: words("Any Bool Character Data Double Error Float Int NSColor NSView String URL UInt Void"),
    },
    rust: {
      label: "Rust", indent: 4, comments: "slash",
      keywords: words("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while"),
      types: words("bool char f32 f64 i8 i16 i32 i64 isize str String u8 u16 u32 u64 usize Vec Option Result Some None Ok Err"),
    },
    shell: {
      label: "Shell", indent: 2, comments: "hash", backticks: true,
      keywords: words("case do done elif else esac export fi for function if in local readonly return select then until while"),
      builtins: words("cd echo printf pwd read set source test true false exit"),
    },
    html: { label: "HTML", indent: 2, comments: "html", tags: true, keywords: new Set() },
    xml: { label: "XML", indent: 2, comments: "html", tags: true, keywords: new Set() },
    css: {
      label: "CSS", indent: 2, comments: "slash", cssColors: true,
      keywords: words("important inherit initial unset auto none block flex grid absolute relative fixed sticky solid transparent"),
    },
    json: { label: "JSON", indent: 2, comments: "none", keywords: words("true false null") },
    yaml: { label: "YAML", indent: 2, comments: "hash", keywords: words("true false null yes no on off") },
    toml: { label: "TOML", indent: 2, comments: "hash", keywords: words("true false") },
    sql: {
      label: "SQL", indent: 2, comments: "slash",
      keywords: words("SELECT FROM WHERE JOIN INNER LEFT RIGHT OUTER ON AS AND OR NOT NULL INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE ALTER DROP INDEX ORDER BY GROUP HAVING LIMIT OFFSET DISTINCT PRIMARY KEY FOREIGN REFERENCES UNION WITH CASE WHEN THEN ELSE END select from where join inner left right outer on as and or not null insert into values update set delete create table alter drop index order by group having limit offset distinct primary key foreign references union with case when then else end"),
    },
    generic: {
      label: "纯文本", indent: 2, comments: "slash",
      keywords: words("class const else false for function if import let new null public return static true var while"),
    },
  };

  const extensions = {
    py: "python", pyw: "python", go: "go",
    js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
    ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
    swift: "swift", rs: "rust", sh: "shell", bash: "shell", zsh: "shell",
    html: "html", htm: "html", vue: "html", svelte: "html",
    xml: "xml", svg: "xml", css: "css", scss: "css", less: "css",
    json: "json", jsonl: "json", jsonc: "json", yaml: "yaml", yml: "yaml", toml: "toml", sql: "sql",
    md: "markdown", markdown: "markdown", java: "java", kt: "kotlin", kts: "kotlin",
    c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp", php: "php", rb: "ruby",
    lua: "lua", graphql: "graphql", gql: "graphql", diff: "diff", patch: "diff",
    ini: "ini", conf: "ini", m: "objectivec", mm: "objectivec",
  };
  const additionalLabels = {
    markdown: "Markdown", java: "Java", kotlin: "Kotlin", c: "C", cpp: "C++", csharp: "C#",
    php: "PHP", ruby: "Ruby", lua: "Lua", graphql: "GraphQL", diff: "Diff", ini: "INI",
    objectivec: "Objective-C", dockerfile: "Dockerfile", makefile: "Makefile",
  };

  function detect(path, text = "") {
    const name = path.split("/").pop().toLowerCase();
    const ext = name.includes(".") ? name.split(".").pop() : "";
    let id = Object.hasOwn(extensions, ext) ? extensions[ext] : undefined;
    if (name === "dockerfile" || name.startsWith("dockerfile.") || ext === "dockerfile") id = "dockerfile";
    if (["makefile", "gnumakefile"].includes(name)) id = "makefile";
    if (!id && [".bashrc", ".zshrc", ".env"].includes(name)) id = "shell";
    if (!id && text.startsWith("#!")) {
      const first = text.split("\n", 1)[0];
      id = /python/.test(first) ? "python" : /node/.test(first) ? "javascript" : /\b(?:bash|zsh|sh)\b/.test(first) ? "shell" : null;
    }
    id ||= "generic";
    let label = definitions[id]?.label ?? additionalLabels[id];
    if (id === "javascript" && ext === "jsx") label = "JavaScript React";
    if (id === "typescript" && ext === "tsx") label = "TypeScript React";
    return { id, label, indent: definitions[id]?.indent ?? 4 };
  }

  const escape = text => String(text).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
  const grammar = id => ({ shell: "bash", html: "xml", toml: "ini" })[id] ?? id;
  const highlightLimit = 240_000;
  const usesHighlight = (id, text) => id !== "generic" && text.length <= highlightLimit &&
    (!!globalThis.hljs?.getLanguage(grammar(id)) || Object.hasOwn(definitions, id));

  function highlight(text, languageId) {
    if (!usesHighlight(languageId, text)) return escape(text) + "\n";
    const mode = grammar(languageId);
    if (globalThis.hljs?.getLanguage(mode)) {
      return hljs.highlight(text, { language: mode, ignoreIllegals: true }).value + "\n";
    }
    const def = definitions[languageId];
    const parts = [];
    if (def.comments === "slash") parts.push("(?<comment>\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*)");
    if (def.comments === "hash") parts.push("(?<comment>#[^\\n]*)");
    if (def.comments === "html") parts.push("(?<comment><!--[\\s\\S]*?-->)");
    const strings = [];
    if (def.tripleStrings) strings.push("\"\"\"[\\s\\S]*?\"\"\"", "'''[\\s\\S]*?'''");
    if (def.backticks) strings.push("`(?:\\\\.|[^`\\\\])*`");
    strings.push('"(?:\\\\.|[^"\\\\])*"', "'(?:\\\\.|[^'\\\\])*'");
    parts.push("(?<string>" + strings.join("|") + ")");
    if (def.tags) parts.push("(?<tag><\\/?[A-Za-z][^>]*>)");
    if (def.cssColors) parts.push("(?<color>#[0-9a-fA-F]{3,8}\\b)");
    parts.push("(?<number>\\b(?:0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b)");
    parts.push("(?<word>[A-Za-z_$][\\w$]*)");
    const tokenPattern = new RegExp(parts.join("|"), "g");
    let output = "", last = 0;
    for (const match of text.matchAll(tokenPattern)) {
      output += escape(text.slice(last, match.index));
      const token = match[0];
      let style = Object.keys(match.groups).find(key => match.groups[key] !== undefined);
      if (style === "word") {
        style = def.keywords?.has(token) ? "keyword" : def.builtins?.has(token) ? "builtin" : def.types?.has(token) ? "type" : "";
      }
      output += style ? `<span class="tok-${style}">${escape(token)}</span>` : escape(token);
      last = match.index + token.length;
    }
    return output + escape(text.slice(last)) + "\n";
  }

  return { detect, highlight, usesHighlight, highlightLimit };
})();

if (typeof module !== "undefined") module.exports = A8Languages;
