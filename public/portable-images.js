const supported = new Map([
  ["image/jpeg", "jpg"], ["image/png", "png"], ["image/gif", "gif"], ["image/webp", "webp"],
]);
const extensions = new Map([...supported].map(([type, extension]) => [extension, type]));
extensions.set("jpeg", "image/jpeg");
const dataImage = /^data:(image\/[a-z]+);base64,([A-Za-z\d+/]+={0,2})$/i;

function slashEscaped(source, index) {
  let count = 0;
  while (source[--index] === "\\") count++;
  return count % 2 !== 0;
}

function codeRanges(body, tokens) {
  const starts = [0];
  for (const match of body.matchAll(/\r\n|\n|\r/g))
    starts.push(match.index + match[0].length);
  return tokens.flatMap(({ type, map }) => map &&
    ["fence", "code_block", "html_block", "math_block"].includes(type)
    ? [[starts[map[0]], starts[map[1]] ?? body.length]] : []);
}

async function rewriteDestinations(body, md, destination) {
  if (!md || !body.includes("![")) return body;
  const tokens = md.parse(body, {});
  const urls = new Set();
  function findImages(items) {
    for (const token of items) {
      if (token.type === "image") urls.add(token.attrGet("src"));
      if (token.children) findImages(token.children);
    }
  }
  findImages(tokens);
  if (!urls.size) return body;

  const ranges = codeRanges(body, tokens);
  const links = /\]\([ \t\r\n]*|^ {0,3}\[[^\]\n]+\]:[ \t\r\n]*|`+/gm;
  const latest = new Map();
  let end = 0, result = "", match;
  while ((match = links.exec(body))) {
    while (ranges.length && ranges[0][1] <= match.index) ranges.shift();
    if (ranges.length && match.index >= ranges[0][0]) {
      links.lastIndex = ranges[0][1];
      continue;
    }
    if (slashEscaped(body, match.index)) continue;
    if (match[0][0] === "`") {
      const after = new RegExp("(?<!`)" + match[0] + "(?!`)", "g");
      after.lastIndex = links.lastIndex;
      const closing = after.exec(body);
      if (closing && (!ranges.length || closing.index < ranges[0][0]))
        links.lastIndex = after.lastIndex;
      continue;
    }
    const start = links.lastIndex;
    const target = md.helpers.parseLinkDestination(body, start, body.length);
    if (!target.ok) continue;
    const normalized = md.normalizeLink(target.str);
    if (!urls.has(normalized)) continue;
    if (!latest.has(normalized)) latest.set(normalized, await destination(normalized));
    const replacement = latest.get(normalized);
    if (!replacement) continue;
    result += body.slice(end, start) +
      (body[start] === "<" ? "<" + replacement + ">" : replacement);
    end = links.lastIndex = target.pos;
  }
  return end ? result + body.slice(end) : body;
}

function binary(base64) {
  return globalThis.Uint8Array.fromBase64?.(base64) ||
    Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function base64(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  const segments = [];
  for (let offset = 0; offset < bytes.length; offset += 24_576)
    segments.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24_576))));
  return segments.join("");
}

export function portablePictures(md, directory) {
  const files = [];
  const paths = new Map();
  let external = 0;
  async function asset(url) {
    if (paths.has(url)) return paths.get(url);
    const embedded = dataImage.exec(url);
    let bytes, type;
    if (embedded) {
      type = embedded[1].toLowerCase();
      if (!supported.has(type)) return "";
      bytes = binary(embedded[2]);
    } else if (/^https?:\/\//i.test(url)) {
      try {
        const response = await fetch(url, {
          credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout?.(8000),
        });
        type = response.headers.get("content-type")?.split(";", 1)[0].toLowerCase();
        if (!response.ok || !supported.has(type)) throw Error("Image download unavailable");
        bytes = new Uint8Array(await response.arrayBuffer());
        if (!bytes.length) throw Error("Empty image");
      } catch {
        external++;
        paths.set(url, "");
        return "";
      }
    } else return "";
    const path = directory + "/image-" + (files.length + 1) + "." + supported.get(type);
    files.push({ path, content: bytes });
    paths.set(url, path);
    return path;
  }
  return {
    files, get external() { return external; },
    rewrite(body, path) {
      const relative = "../".repeat(path.split("/").length - 1);
      return rewriteDestinations(body, md, async (url) => {
        const file = await asset(url);
        return file ? relative + file : "";
      });
    },
  };
}

export function reembedPictures(body, md, path, files, cache) {
  return rewriteDestinations(body, md, async (link) => {
    if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(link)) return "";
    const base = new URL(path.split("/").map(encodeURIComponent).join("/"), "https://folder.invalid/");
    let relative;
    try {
      relative = decodeURIComponent(new URL(link, base).pathname.slice(1));
    } catch {
      return "";
    }
    const file = files.get(relative);
    const type = extensions.get(relative.match(/\.([a-z]+)$/i)?.[1]?.toLowerCase());
    if (!file || !type) return "";
    if (!cache.has(relative)) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      cache.set(relative, "data:" + type + ";base64," + base64(bytes));
    }
    return cache.get(relative);
  });
}
