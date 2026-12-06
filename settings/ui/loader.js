/*
 * Open WebUI UI fixes.
 *
 * 1. The "(i)" info button under an answer shows its usage as a scrollable
 *    pop-up instead of a small tooltip that is hard to read on a phone.
 * 2. Plain-text code blocks wrap and lose the line numbers and Run button.
 *
 * How it hooks in: Open WebUI's index.html loads /static/loader.js on every page
 * (the file ships empty). At start, Open WebUI copies /app/build/static/loader.js
 * into the served static folder; compose.yaml mounts this file there. It runs
 * in the browser only: no imports, no network.
 *
 * What it does: a capture-phase click on a button whose id starts with "info-"
 * (Open WebUI renders <button id="info-{message.id}"> inside its Tooltip). The
 * Tooltip attaches a tippy instance to the button's wrapper element, so that
 * wrapper carries element._tippy. We read _tippy.props.content (an HTML string),
 * strip it to plain text with a DOMParser, and show it in a scrollable modal.
 *
 * If Open WebUI changes the info button's id or its Tooltip, this file finds no
 * _tippy and does nothing, so the old tooltip stays.
 */
(function () {
  if (typeof document === "undefined") return;

  /*
   * Code blocks with no language, or text, plaintext, txt or prompt, render
   * as plain wrapped text with only the Copy button (Open WebUI has no
   * setting for it). A fence with a real language keeps the editor, the
   * line numbers and the Run and Save buttons.
   */
  var PLAIN_BLOCKS_STYLE_ID = "fact-chat-plain-blocks";
  var PLAIN_BLOCKS_CSS = `div:has(> [class~="language-"]) .run-code-button, div:has(> [class~="language-"]) .save-code-button,
div:has(> .language-text) .run-code-button, div:has(> .language-text) .save-code-button,
div:has(> .language-plaintext) .run-code-button, div:has(> .language-plaintext) .save-code-button,
div:has(> .language-txt) .run-code-button, div:has(> .language-txt) .save-code-button,
div:has(> .language-prompt) .run-code-button, div:has(> .language-prompt) .save-code-button { display: none !important; }
:is([class~="language-"], .language-text, .language-plaintext, .language-txt, .language-prompt) .cm-gutters { display: none !important; }
:is([class~="language-"], .language-text, .language-plaintext, .language-txt, .language-prompt) :is(.cm-content, .cm-line, code) { white-space: pre-wrap !important; word-break: break-word !important; overflow-wrap: anywhere !important; }
:is([class~="language-"], .language-text, .language-plaintext, .language-txt, .language-prompt) .cm-scroller { overflow-x: hidden !important; }
:is([class~="language-"], .language-text, .language-plaintext, .language-txt, .language-prompt) .cm-content { flex-shrink: 1 !important; min-width: 0 !important; width: 100% !important; }
:is([class~="language-"], .language-text, .language-plaintext, .language-txt, .language-prompt) :is(.cm-content, code) { font-family: inherit !important; }
`;

  if (document.head && !document.getElementById(PLAIN_BLOCKS_STYLE_ID)) {
    var plainBlocksStyle = document.createElement("style");
    plainBlocksStyle.id = PLAIN_BLOCKS_STYLE_ID;
    plainBlocksStyle.textContent = PLAIN_BLOCKS_CSS;
    document.head.appendChild(plainBlocksStyle);
  }

  var modal = null; // at most one modal at a time

  function closeModal() {
    if (!modal) return;
    if (modal._scroll !== undefined) {
      document.body.style.overflow = modal._scroll;
    }
    modal.remove();
    modal = null;
  }

  function openModal(text) {
    closeModal(); // a second open replaces the first

    var dark = document.documentElement.classList.contains("dark");

    var backdrop = document.createElement("div");
    Object.assign(backdrop.style, {
      position: "fixed", top: "0", left: "0",
      width: "100vw", height: "100vh",
      backgroundColor: "rgba(0,0,0,0.5)", zIndex: "9999",
      display: "flex", alignItems: "center", justifyContent: "center",
      fontFamily: "system-ui, sans-serif"
    });
    backdrop.setAttribute("role", "dialog");
    backdrop.setAttribute("aria-modal", "true");

    var panel = document.createElement("div");
    Object.assign(panel.style, {
      maxWidth: "640px", width: "calc(100% - 32px)",
      maxHeight: "80vh", overflow: "auto",
      webkitOverflowScrolling: "touch",
      borderRadius: "12px", padding: "16px",
      backgroundColor: dark ? "#1f2937" : "#ffffff",
      color: dark ? "#e5e7eb" : "#111827",
      boxShadow: "0 10px 30px rgba(0,0,0,0.35)"
    });

    var title = document.createElement("div");
    title.textContent = "Message info";
    Object.assign(title.style, { fontSize: "16px", fontWeight: "600", marginBottom: "12px" });

    var pre = document.createElement("pre");
    pre.textContent = text;
    Object.assign(pre.style, {
      whiteSpace: "pre-wrap", wordBreak: "break-word",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      fontSize: "13px", margin: "0"
    });

    var close = document.createElement("button");
    close.textContent = "Close";
    Object.assign(close.style, {
      marginTop: "12px", padding: "8px 16px",
      border: "none", borderRadius: "8px", cursor: "pointer",
      backgroundColor: dark ? "#ffffff" : "#111827",
      color: dark ? "#111827" : "#ffffff"
    });

    panel.appendChild(title);
    panel.appendChild(pre);
    panel.appendChild(close);

    // Clicking the backdrop (outside the panel) closes the modal.
    backdrop.addEventListener("click", function (e) {
      if (e.target === backdrop) closeModal();
    });
    // Escape closes the modal.
    function onKey(e) { if (e.key === "Escape") closeModal(); }
    // The Close button closes the modal.
    close.addEventListener("click", closeModal);

    modal = backdrop;
    modal._scroll = document.body ? document.body.style.overflow : "";
    modal.addEventListener("keydown", onKey);
    if (document.body) document.body.style.overflow = "hidden";

    backdrop.appendChild(panel);
    document.body.appendChild(backdrop);
    close.focus();
  }

  function stripToText(content) {
    if (typeof content !== "string" || !content.trim()) return null;
    try {
      return new DOMParser().parseFromString(content, "text/html").body.textContent;
    } catch (err) {
      return null;
    }
  }

  document.addEventListener("click", function (event) {
    // Capture phase: run before tippy's own (touch) tooltip handling, so a tap
    // on a touch device also opens the modal.
    var target = event.target;
    var button = target && target.closest ? target.closest('button[id^="info-"]') : null;
    if (!button) return;

    // Walk up from the button to the wrapper that carries tippy's instance.
    var el = button;
    while (el && el !== document.body) {
      var tippy = el._tippy;
      if (tippy) {
        var text = stripToText(tippy.props && tippy.props.content);
        if (text) {
          if (typeof tippy.hide === "function") tippy.hide();
          event.preventDefault();
          openModal(text);
        }
        return;
      }
      el = el.parentElement;
    }
  }, true);
})();
