# Paste Channel Verification — dsh-vscode-bridge v0.3.34

## Browser Console Test

After the bridge loads and handshakes (bridgeToken is set), run in the browser DevTools console:

```js
// 1. Verify [data-composer-input] exists (Lexical composer mounted)
const composer = document.querySelector('[data-composer-input]');
console.assert(composer, '[data-composer-input] not found — Lexical not mounted?');

// 2. Dispatch a paste event with test text
const dt = new DataTransfer();
dt.setData('text/plain', '__PASTE_TEST__');
const evt = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
composer.dispatchEvent(evt);

// 3. Check: the text should appear in the composer's text content
//    (Lexical handles the paste internally; check the DOM after a tick)
setTimeout(() => {
  const hasText = composer.textContent.includes('__PASTE_TEST__');
  console.assert(hasText, 'Paste text not found in composer — Lexical may not have handled the event');
  console.log('Paste channel verification:', hasText ? 'PASS ✓' : 'FAIL ✗');
}, 100);
```

## What this verifies
- `ClipboardEvent("paste")` with `DataTransfer` is correctly dispatched on `[data-composer-input]`
- Lexical's paste handler (which listens for paste events on the composer node) receives and processes the text
- This is the same mechanism dsh's keymap.ts uses internally

## Verification gap
- The bridgeToken guard (`bridgeToken === ""` → no intercept) is only testable in the live VS Code extension host
- IME composition scenarios (Chinese/Japanese input) are not covered — Lexical's own IME handling should apply, but paste during composition is untested
- Image/rich paste is not tested — the bridge only reads `text/plain` from the host clipboard, so image paste still requires host-side support

## Manual integration test in VS Code
1. Open a DSH chat in VS Code with the extension active
2. Copy some text to system clipboard (Cmd+C elsewhere)
3. Click into the chat input box, press Cmd+V
4. Expected: text appears in the Lexical composer input
5. Check DevTools console for `[dsh-vscode-bridge]` logs if it doesn't work
