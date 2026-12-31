#!/usr/bin/env node
// Fails when a committed lockfile takes a package from another registry than the public one. A lockfile keeps the
// address of whatever registry the machine that wrote it was set to use, so one made behind a private feed or a mirror
// installs only for people that feed lets in (#1046). GitHub passes because a package.json asks for it by address; no
// machine's settings put it there. It never prints the other registry's name, which can be an internal one.
//
//   node tools/lockfiles/check.mjs <folder>   # a git checkout
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

const REGISTRY = "registry.npmjs.org";
const GITHUB = ["github.com", "codeload.github.com"];

/** The file or repository at the end of an address, never its host. */
const last = (address) => address.replace(/^([a-z+]+:\/\/[^/]*|[^/:]*:)/, "").split(/[#?]/)[0].split("/").pop() || "one with no name";

function whole(text, start) {
  if (!start.test(text) || /^(<{7}|={7}|>{7})( |\r?$)/m.test(text)) throw new Error("it's empty, half merged or not a lockfile this check knows");
}

function* npm(text) {
  function* walk(entries) {
    for (const [name, entry] of Object.entries(entries ?? {})) {
      // npm 6 writes a tarball's or a repository's address as the version, and another package's as npm:name@version.
      const address = entry.resolved ?? (/^(?!npm:)[^:]+:/.test(entry.version) ? entry.version : undefined);
      if (typeof address === "string" && !entry.link) yield { name: name.replace(/^.*node_modules\//, ""), address };
      yield* walk(entry.dependencies);
    }
  }
  const lock = JSON.parse(text);
  if (!lock.lockfileVersion) throw new Error("it has no lockfileVersion");
  yield* walk(lock.packages);
  yield* walk(lock.dependencies); // npm 6 reads these; npm 7 and 8 write both
}

function* pnpm(text) {
  whole(text, /^lockfileVersion:/m);
  for (const [, address] of text.matchAll(/(?:^\s+|[{,]\s*)(?:tarball|repo|registry):\s+['"]?((?:[a-z+]+:\/\/|[\w.-]+@[\w.-]+:)[^\s'",}]+)/gm)) yield { name: last(address), address };
}

function* yarn(text) {
  whole(text, /^(# yarn lockfile v1|__metadata:)/m);
  for (const [, address] of text.matchAll(/^\s+resolved "?([^"\s]+)/gm)) yield { name: last(address), address };
  for (const [, name, from] of text.matchAll(/^\s+resolution: "(@?[^@"]+)@([^"]+)"/gm)) {
    const archive = from.match(/__archiveUrl=([^&]+)/);
    if (archive) yield { name, address: decodeURIComponent(archive[1]) };
    else if (!/^(npm|workspace|patch|virtual|portal|link):/.test(from)) yield { name, address: from };
  }
}

const KINDS = { "package-lock.json": npm, "npm-shrinkwrap.json": npm, "pnpm-lock.yaml": pnpm, "yarn.lock": yarn };
export const LOCKFILES = Object.keys(KINDS);

function isPublic(address, file) {
  if (/^(file|github):/.test(address)) return true;
  let url;
  try {
    url = new URL(address.replace(/^([\w.-]+@[\w.-]+):(?!\/\/)/, "ssh://$1/"));
  } catch {
    return false;
  }
  if (GITHUB.includes(url.host)) return ["https:", "git+https:", "ssh:", "git+ssh:"].includes(url.protocol);
  // registry.yarnpkg.com is the public registry under the name yarn writes when nobody sets another.
  return url.protocol === "https:" && (url.host === REGISTRY || (file === "yarn.lock" && url.host === "registry.yarnpkg.com"));
}

/** The packages one lockfile takes from somewhere else. `file` is its name, which says what kind it is. */
export const elsewhere = (file, text) => [...KINDS[file](text)].filter(({ address }) => !isPublic(address, file));

/** Every committed lockfile in `root`, and a line for each one that takes packages from somewhere else. */
export function check(root) {
  const files = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\0").filter((path) => Object.hasOwn(KINDS, basename(path)));
  const wrong = [];
  for (const path of files) {
    let found;
    try {
      found = elsewhere(basename(path), readFileSync(join(root, path), "utf8"));
    } catch (error) {
      wrong.push(`\`${path}\` can't be read: ${error.message}`);
      continue;
    }
    if (!found.length) continue;
    const names = [...new Set(found.map(({ name }) => name))];
    wrong.push(`\`${path}\` takes ${names.length} ${names.length === 1 ? "package" : "packages"} from a registry that isn't public: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`);
  }
  return { files, wrong };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = process.argv[2] ?? ".";
  try {
    if (!statSync(root).isDirectory()) throw new Error("not a folder");
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR" && error.message !== "not a folder") throw error;
    console.error(`No such folder: ${root}`);
    process.exit(1);
  }
  const { files, wrong } = check(root);
  for (const line of wrong) console.log(`::error::${line}`);
  if (wrong.length) {
    console.log("To fix it: https://github.com/ourostack/.github/blob/main/tools/lockfiles/README.md#fix-a-lockfile");
    process.exit(1);
  }
  console.log(files.length ? `Only public addresses in ${files.join(", ")}` : "No lockfile here");
}
