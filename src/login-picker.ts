import readline from "node:readline";

const options = ["Codex", "Agent Plan", "Other providers"] as const;
type Option = typeof options[number];

/** Release the terminal before readline starts asking for credentials. */
export function selectLogins(detected: boolean, optional: boolean, preselectCodex = false): Promise<Option[] | undefined> {
  const input = process.stdin, output = process.stdout;
  const raw = Boolean(input.isRaw), flowing = input.readableFlowing;
  const color = !process.env.NO_COLOR && process.env.TERM !== "dumb" && process.env.FORCE_COLOR !== "0";
  const selected = new Set<Option>(preselectCodex ? ["Codex"] : []);
  const hints = [detected ? "Codex CLI detected" : "ChatGPT", "Direct account or gateway", "OAuth or API key"];
  const title = optional ? "Add or change a login" : "Choose sign-ins";
  let focus = 0, height = 0;
  let message = "";

  function clear() {
    if (height) output.write(`\r\x1b[${height - 1}A\x1b[J`);
    height = 0;
  }
  function draw() {
    const width = Math.max(1, (output.columns || 80) - 1);
    const rows = [`${title}  (${selected.size} selected)`, ...options.map((name, i) => {
      const label = `${i === focus ? ">" : " "} [${selected.has(name) ? "x" : " "}] ${name}`;
      const full = `${label}  ·  ${hints[i]}`;
      return full.length <= width ? full : label;
    })];
    const enter = optional && !selected.size ? "Skip" : "Confirm";
    const help = `↑↓ Move   Space Toggle   Enter ${enter}   Esc Cancel`;
    if (message) rows.push(message);
    else if (width >= help.length) rows.push(help);
    else rows.push("↑↓ Move  Space Toggle", `Enter ${enter}  Esc Cancel`);
    clear();
    height = rows.length;
    output.write(rows.map((line, index) => {
      const text = line.slice(0, width);
      return color && index === focus + 1 ? `\x1b[1;36m${text}\x1b[0m` : text;
    }).join("\n"));
  }

  return new Promise((resolve, reject) => {
    function finish(result: "accept" | "escape" | "cancel") {
      input.off("keypress", onKey);
      input.off("end", cancel);
      output.off("resize", draw);
      if (!flowing) input.pause();
      input.setRawMode?.(raw);
      clear();
      output.write("\x1b[?25h");
      if (result === "cancel") reject(new Error("Sign-in cancelled."));
      else resolve(result === "escape" ? undefined : options.filter(item => selected.has(item)));
    }
    function cancel() { finish("cancel"); }
    function onKey(_: string, key: readline.Key) {
      if (key.ctrl && (key.name === "c" || key.name === "d")) return cancel();
      if (key.name === "escape") return finish("escape");
      message = "";
      if (key.name === "up" || key.name === "down") {
        focus = (focus + (key.name === "up" ? -1 : 1) + options.length) % options.length;
      } else if (key.name === "space") {
        const item = options[focus]!;
        if (!selected.delete(item)) selected.add(item);
      } else if (key.name === "return" || key.name === "enter") {
        if (selected.size || optional) return finish("accept");
        message = "Space to select, Esc to cancel";
      } else return;
      draw();
    }
    readline.emitKeypressEvents(input);
    input.setRawMode?.(true);
    input.on("keypress", onKey);
    input.once("end", cancel);
    output.on("resize", draw);
    output.write("\x1b[?25l");
    draw();
    input.resume();
  });
}
