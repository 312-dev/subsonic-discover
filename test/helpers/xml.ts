/**
 * A strict, small XML parser for tests: it throws on anything that is not well formed
 * (mismatched or unclosed tags, unquoted or duplicate attributes, stray `<` or `&`, unknown
 * entities) and returns a tree for assertions.
 */
export interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

const NAME = /^[A-Za-z_][\w.-]*/;
const ENTITY = /^&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/;

function decode(raw: string, where: string): string {
  let out = '';
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index] as string;
    if (char === '<') {
      throw new Error(`raw < in ${where}`);
    }
    if (char === '&') {
      const match = ENTITY.exec(raw.slice(index));
      if (!match) {
        throw new Error(`bad entity in ${where}: ${raw.slice(index, index + 10)}`);
      }
      const name = match[1] as string;
      out +=
        name === 'amp'
          ? '&'
          : name === 'lt'
            ? '<'
            : name === 'gt'
              ? '>'
              : name === 'quot'
                ? '"'
                : name === 'apos'
                  ? "'"
                  : String.fromCodePoint(
                      Number(name.startsWith('#x') ? `0x${name.slice(2)}` : name.slice(1)),
                    );
      index += match[0].length - 1;
    } else {
      out += char;
    }
  }
  return out;
}

export function parseXml(source: string): XmlNode {
  let text = source;
  const declaration = /^<\?xml[^?]*\?>\s*/.exec(text);
  if (declaration) {
    text = text.slice(declaration[0].length);
  }
  let position = 0;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  while (position < text.length) {
    const next = text.indexOf('<', position);
    const chunk = next === -1 ? text.slice(position) : text.slice(position, next);
    if (chunk.trim()) {
      const parent = stack[stack.length - 1];
      if (!parent) {
        throw new Error('text outside the root element');
      }
      parent.text += decode(chunk, `<${parent.name}> text`);
    }
    if (next === -1) {
      break;
    }
    const end = text.indexOf('>', next);
    if (end === -1) {
      throw new Error('unterminated tag');
    }
    const tag = text.slice(next + 1, end);
    position = end + 1;
    if (tag.startsWith('/')) {
      const name = tag.slice(1).trim();
      const open = stack.pop();
      if (!open || open.name !== name) {
        throw new Error(`mismatched closing tag </${name}>`);
      }
      continue;
    }
    const selfClosing = tag.endsWith('/');
    const body = selfClosing ? tag.slice(0, -1) : tag;
    const nameMatch = NAME.exec(body);
    if (!nameMatch) {
      throw new Error(`bad tag name in <${tag}>`);
    }
    const node: XmlNode = { name: nameMatch[0], attrs: {}, children: [], text: '' };
    let rest = body.slice(nameMatch[0].length);
    for (;;) {
      rest = rest.replace(/^\s+/, '');
      if (!rest) {
        break;
      }
      const attr = /^([A-Za-z_:][\w:.-]*)="([^"]*)"/.exec(rest);
      if (!attr) {
        throw new Error(`malformed attribute in <${node.name}>: ${rest.slice(0, 30)}`);
      }
      const key = attr[1] as string;
      if (key in node.attrs) {
        throw new Error(`duplicate attribute ${key} in <${node.name}>`);
      }
      node.attrs[key] = decode(attr[2] as string, `attribute ${key}`);
      rest = rest.slice(attr[0].length);
    }
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
    } else if (root) {
      throw new Error('more than one root element');
    } else {
      root = node;
    }
    if (!selfClosing) {
      stack.push(node);
    }
  }
  if (stack.length > 0 || !root) {
    throw new Error('unclosed elements');
  }
  return root;
}

export function find(node: XmlNode, name: string): XmlNode[] {
  return node.children.filter((child) => child.name === name);
}
