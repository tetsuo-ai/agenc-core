/** An element of a property list, with its text decoded. */
export interface PlistElement {
  readonly name: string;
  readonly text: string;
  readonly children: readonly PlistElement[];
}

const TOKEN =
  /<\?xml [^<>]*\?>|<!DOCTYPE [^<>]*>|<(?<close>\/?)(?<name>[A-Za-z]+)(?: [A-Za-z]+="[^"<&]*")*(?<empty>\/?)>|(?<text>[^<]+)/uy;
const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
};

function decode(text: string): string {
  return text.replace(/&(?:([a-z]+);)?/gu, (reference, name?: string) => {
    const character = name === undefined ? undefined : ENTITIES[name];
    if (character === undefined) throw new Error(`property list: unknown reference ${reference}`);
    return character;
  });
}

/** Reads a property list strictly: whatever is not well-formed throws. */
export function readPlist(source: string): PlistElement {
  const document = { name: "", text: "", children: [] as PlistElement[] };
  const open = [document];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < source.length) {
    const at = TOKEN.lastIndex;
    const { close, name, empty, text } = TOKEN.exec(source)?.groups ?? {};
    if (TOKEN.lastIndex === 0) throw new Error(`property list: unreadable at ${at}`);
    const parent = open.at(-1)!;
    if (text !== undefined) {
      parent.text += decode(text);
    } else if (close) {
      if (parent.name !== name || open.length === 1) throw new Error(`property list: </${name}> closes ${parent.name}`);
      open.pop();
    } else if (name !== undefined) {
      const element = { name, text: "", children: [] as PlistElement[] };
      parent.children.push(element);
      if (!empty) open.push(element);
    }
  }
  if (open.length !== 1 || document.text.trim() !== "" || document.children.length !== 1) {
    throw new Error("property list: not one closed root element");
  }
  return document.children[0]!;
}

/** The entries of a `dict` element. Every key has a value and stands once. */
export function plistEntries(dict: PlistElement | undefined): ReadonlyMap<string, PlistElement> {
  if (dict?.name !== "dict" || dict.children.length % 2 !== 0) {
    throw new Error("property list: not a dict of keys and values");
  }
  const entries = new Map<string, PlistElement>();
  for (let index = 0; index < dict.children.length; index += 2) {
    const [key, value] = dict.children.slice(index, index + 2) as [PlistElement, PlistElement];
    if (key.name !== "key" || value.name === "key" || entries.has(key.text)) {
      throw new Error(`property list: bad key ${key.text}`);
    }
    entries.set(key.text, value);
  }
  return entries;
}
