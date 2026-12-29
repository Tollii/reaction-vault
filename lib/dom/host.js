// Blood Web DOM Runtime ("BVO1" binary opcode patcher & keyed DOM morpher)
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

const OP_CLEAR = 1;
const OP_OPEN = 2;
const OP_OPEN_SVG = 3;
const OP_CLOSE = 4;
const OP_TEXT = 5;
const OP_ATTR = 6;
const OP_PROP_STR = 7;
const OP_PROP_BOOL = 8;
const OP_ON = 9;
const OP_RAW_HTML = 10;
const OP_KEY = 11;
const OP_CMD = 12;

export const EV_CLICK = 1;
export const EV_INPUT = 2;
export const EV_CHANGE = 3;
export const EV_SUBMIT = 4;
export const EV_MOUSEENTER = 5;
export const EV_MOUSELEAVE = 6;
export const EV_KEYDOWN = 7;
export const EV_FOCUS = 8;
export const EV_BLUR = 9;
const EV_STOP = 128;
const EV_PREVENT = 64;

const SVG_NS = "http://www.w3.org/2000/svg";

function parseBvoFrame(bytes) {
  if (
    bytes.byteLength < 4 ||
    bytes[0] !== 66 ||
    bytes[1] !== 86 ||
    bytes[2] !== 79 ||
    bytes[3] !== 49
  ) {
    throw new Error("blood-dom: invalid BVO1 header");
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 4;
  const readU32 = () => {
    const v = view.getUint32(pos, true);
    pos += 4;
    return v;
  };
  const readStr = () => {
    const len = readU32();
    if (len === 0) return "";
    const s = decoder.decode(bytes.subarray(pos, pos + len));
    pos += len;
    return s;
  };

  const frag = document.createDocumentFragment();
  const stack = [frag];
  const cmds = [];
  let hasDom = false;

  while (pos < bytes.byteLength) {
    const op = bytes[pos++];
    const cur = stack[stack.length - 1];

    switch (op) {
      case OP_CLEAR:
        hasDom = true;
        break;
      case OP_OPEN: {
        const tag = readStr();
        const el = document.createElement(tag);
        cur.appendChild(el);
        stack.push(el);
        break;
      }
      case OP_OPEN_SVG: {
        const tag = readStr();
        const el = document.createElementNS(SVG_NS, tag);
        cur.appendChild(el);
        stack.push(el);
        break;
      }
      case OP_CLOSE:
        if (stack.length > 1) stack.pop();
        break;
      case OP_TEXT: {
        const txt = readStr();
        cur.appendChild(document.createTextNode(txt));
        break;
      }
      case OP_ATTR: {
        const name = readStr();
        const val = readStr();
        if (cur && cur.nodeType === 1) {
          if (name === "class" && typeof cur.className === "string") {
            cur.className = val;
          } else {
            cur.setAttribute(name, val);
          }
        }
        break;
      }
      case OP_PROP_STR: {
        const name = readStr();
        const val = readStr();
        if (cur && cur.nodeType === 1) {
          cur[name] = val;
          cur.__bProps = cur.__bProps || {};
          cur.__bProps[name] = val;
        }
        break;
      }
      case OP_PROP_BOOL: {
        const name = readStr();
        const val = bytes[pos++] !== 0;
        if (cur && cur.nodeType === 1) {
          cur[name] = val;
          cur.__bProps = cur.__bProps || {};
          cur.__bProps[name] = val;
        }
        break;
      }
      case OP_ON: {
        const flags = bytes[pos++];
        const id = readU32();
        if (cur && cur.nodeType === 1) {
          const ev = flags & 63;
          cur.__bEv = cur.__bEv || {};
          cur.__bEv[ev] = {
            id,
            stop: (flags & EV_STOP) !== 0,
            prevent: (flags & EV_PREVENT) !== 0,
          };
        }
        break;
      }
      case OP_RAW_HTML: {
        const html = readStr();
        if (cur && cur.nodeType === 1) {
          const tpl = document.createElement("template");
          tpl.innerHTML = html;
          for (const node of Array.from(tpl.content.childNodes)) {
            if (node.nodeType === 1) node.__bRawSvg = html;
            cur.appendChild(node);
          }
        }
        break;
      }
      case OP_KEY: {
        const key = readStr();
        if (cur && cur.nodeType === 1) {
          cur.setAttribute("data-bkey", key);
        }
        break;
      }
      case OP_CMD: {
        const kind = bytes[pos++];
        const payload = readStr();
        cmds.push({ kind, payload });
        break;
      }
      default:
        throw new Error(`blood-dom: unknown opcode ${op}`);
    }
  }

  return { frag, cmds, hasDom };
}

function syncElement(oldEl, newEl) {
  // Preserve loaded <img> src and <video> poster managed by media cache hydration
  const isMedia = oldEl.tagName === "IMG" || oldEl.tagName === "VIDEO";

  // Copy event bindings
  oldEl.__bEv = newEl.__bEv;

  // Remove stale attributes
  for (let i = oldEl.attributes.length - 1; i >= 0; i--) {
    const attr = oldEl.attributes[i];
    if (isMedia && (attr.name === "src" || attr.name === "poster") && !newEl.hasAttribute(attr.name)) {
      continue;
    }
    if (!newEl.hasAttribute(attr.name)) {
      oldEl.removeAttribute(attr.name);
    }
  }

  // Apply updated attributes
  for (let i = 0; i < newEl.attributes.length; i++) {
    const attr = newEl.attributes[i];
    if (oldEl.getAttribute(attr.name) !== attr.value) {
      if (attr.name === "class" && typeof oldEl.className === "string") {
        oldEl.className = attr.value;
      } else {
        oldEl.setAttribute(attr.name, attr.value);
      }
    }
  }

  // Sync JS properties (preserving cursor/focus on active inputs)
  if (newEl.__bProps) {
    for (const [k, v] of Object.entries(newEl.__bProps)) {
      if (k === "value" && oldEl === document.activeElement && oldEl.value === v) {
        continue;
      }
      if (oldEl[k] !== v) {
        oldEl[k] = v;
      }
    }
  }

  morphChildren(oldEl, newEl);
}

function morphChildren(parent, nextParent) {
  const keyedOld = new Map();
  for (const child of Array.from(parent.childNodes)) {
    if (child.nodeType === 1) {
      const k = child.getAttribute("data-bkey");
      if (k) keyedOld.set(k, child);
    }
  }

  const nextNodes = Array.from(nextParent.childNodes);
  let cursor = parent.firstChild;

  for (let i = 0; i < nextNodes.length; i++) {
    const nextNode = nextNodes[i];
    const nextKey = nextNode.nodeType === 1 ? nextNode.getAttribute("data-bkey") : null;

    if (nextKey && keyedOld.has(nextKey)) {
      const matched = keyedOld.get(nextKey);
      keyedOld.delete(nextKey);
      if (matched !== cursor) {
        parent.insertBefore(matched, cursor);
      } else {
        cursor = cursor.nextSibling;
      }
      syncElement(matched, nextNode);
      continue;
    }

    // Skip over any keyed old node at cursor that belongs later
    while (cursor && cursor.nodeType === 1 && cursor.getAttribute("data-bkey") && keyedOld.has(cursor.getAttribute("data-bkey"))) {
      cursor = cursor.nextSibling;
    }

    if (!cursor) {
      parent.appendChild(nextNode);
      continue;
    }

    if (
      cursor.nodeType === nextNode.nodeType &&
      cursor.nodeType === 1 &&
      cursor.__bRawSvg !== undefined &&
      nextNode.__bRawSvg !== undefined
    ) {
      const nextSib = cursor.nextSibling;
      if (cursor.__bRawSvg !== nextNode.__bRawSvg) {
        parent.replaceChild(nextNode, cursor);
      }
      cursor = nextSib;
    } else if (
      cursor.nodeType === nextNode.nodeType &&
      (cursor.nodeType === 3 || (cursor.nodeType === 1 && cursor.tagName === nextNode.tagName && !cursor.getAttribute("data-bkey") && !nextKey && cursor.__bRawSvg === undefined && nextNode.__bRawSvg === undefined))
    ) {
      if (cursor.nodeType === 3) {
        if (cursor.nodeValue !== nextNode.nodeValue) {
          cursor.nodeValue = nextNode.nodeValue;
        }
      } else {
        syncElement(cursor, nextNode);
      }
      cursor = cursor.nextSibling;
    } else {
      parent.insertBefore(nextNode, cursor);
    }
  }

  // Remove remaining stale siblings
  while (cursor) {
    const next = cursor.nextSibling;
    parent.removeChild(cursor);
    cursor = next;
  }
  for (const leftover of keyedOld.values()) {
    if (leftover.parentNode === parent) {
      parent.removeChild(leftover);
    }
  }
}

export function createDomHost(root, onEvent, onPostRender) {
  let hoveredNodes = new Set();

  function dispatchMatch(evCode, domEvent, target) {
    let cur = target;
    while (cur && cur !== root.parentNode) {
      const binding = cur.__bEv && cur.__bEv[evCode];
      if (binding) {
        if (binding.prevent) domEvent.preventDefault();
        if (binding.stop) domEvent.stopPropagation();
        let payload = "";
        if (evCode === EV_INPUT || evCode === EV_CHANGE) {
          const el = domEvent.target;
          if (el && el.type === "checkbox") {
            payload = el.checked ? "1" : "0";
          } else if (el && typeof el.value === "string") {
            payload = el.value;
          }
        }
        onEvent(binding.id, payload);
        return;
      }
      cur = cur.parentNode;
    }
  }

  root.addEventListener("click", (e) => dispatchMatch(EV_CLICK, e, e.target));
  root.addEventListener("input", (e) => dispatchMatch(EV_INPUT, e, e.target));
  root.addEventListener("change", (e) => dispatchMatch(EV_CHANGE, e, e.target));
  root.addEventListener("submit", (e) => dispatchMatch(EV_SUBMIT, e, e.target));

  // Emulate delegated mouseenter/mouseleave on elements with EV_MOUSEENTER / EV_MOUSELEAVE
  root.addEventListener("pointerover", (e) => {
    let cur = e.target;
    while (cur && cur !== root.parentNode) {
      if (cur.__bEv && cur.__bEv[EV_MOUSEENTER] && !hoveredNodes.has(cur)) {
        hoveredNodes.add(cur);
        onEvent(cur.__bEv[EV_MOUSEENTER].id, "");
      }
      cur = cur.parentNode;
    }
  });

  root.addEventListener("pointerout", (e) => {
    const related = e.relatedTarget;
    for (const node of Array.from(hoveredNodes)) {
      if (!node.isConnected || (related && node.contains(related))) continue;
      hoveredNodes.delete(node);
      if (node.__bEv && node.__bEv[EV_MOUSELEAVE]) {
        onEvent(node.__bEv[EV_MOUSELEAVE].id, "");
      }
    }
  });

  return {
    applyFrame(bytes) {
      const { frag, cmds, hasDom } = parseBvoFrame(bytes);
      if (hasDom) {
        morphChildren(root, frag);
        if (onPostRender) onPostRender(root);
      }
      return cmds;
    },
  };
}
