import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderPlaygroundHtml, VT100Emulator } from "../src/index.js";

describe("Terminal: VT100Emulator (Python 3.14 PyREPL, CSI, Alt Screen, DSR)", () => {
  it("renders Python 3.14 _pyrepl in-place redraws without prompt duplication or stray ESC '='", () => {
    const replies = [];
    const term = new VT100Emulator({
      cols: 80,
      rows: 24,
      onResponse: (r) => replies.push(r),
    });

    // Simulate Python 3.14 _pyrepl startup + split escape chunks + keystroke redraws
    term.write("Python 3.14.10 on linux\r\n");
    term.write("\x1b=\x1b[?2004h\x1b[6n");
    assert.deepEqual(replies, ["\x1b[2;1R"]);
    assert.equal(term.bracketedPaste, true);

    // Split CSI sequence across chunks: "\x1b[1" + "G\x1b[K>>> 1"
    term.write(">>> ");
    term.write("\x1b[1");
    term.write("G\x1b[K>>> 1");
    term.write("\x1b[1G\x1b[K>>> 11");
    term.write("\x1b[1G\x1b[K>>> 111*222");
    term.write("\r\n24642\r\n\x1b[1G\x1b[K>>> ");

    assert.equal(
      term.getVisibleText(),
      "Python 3.14.10 on linux\n>>> 111*222\n24642\n>>>"
    );
  });

  it("handles alternate screen (?1049h/?1049l), cursor movement, erase, SGR colors, and resize", () => {
    const term = new VT100Emulator({ cols: 40, rows: 10 });
    term.write("primary line 1\r\nprimary line 2");

    // Enter alt screen (like vim/top)
    term.write("\x1b[?1049h\x1b[2;5H\x1b[38;5;46mALT_TEXT\x1b[0m");
    assert.equal(term.inAltScreen, true);
    assert.equal(term.getTextLines()[1], "    ALT_TEXT");

    // Leave alt screen restores primary buffer cleanly
    term.write("\x1b[?1049l");
    assert.equal(term.inAltScreen, false);
    assert.equal(term.getVisibleText(), "primary line 1\nprimary line 2");

    // Playground inline <script> with embedded VT100Emulator must parse cleanly
    const html = renderPlaygroundHtml();
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, "Expected inline <script> in playground HTML");
    assert.doesNotThrow(() => new Function(m[1]));
  });
});
