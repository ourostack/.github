import { mayDecide } from "./red-owner.mjs";

// Everything the PR still waits on, oldest first: each "Waiting on ..." comment by somebody with write access. A "No longer
// waiting ..." one ends the hold its marker names, or the only one standing when it names none and no end before it did. A quoted line is neither. `gh ouro-pr` writes both, and its
// holds reads them the same way. It ends a wait it wrote in the wait's own comment, because GitHub often refuses new ones: that
// one's marker names itself, and what it waited for is quoted below the marker.
export const standingWaits = (pr) => everyWait(pr).filter((hold) => !hold.ended).map((hold) => hold.said);

const firstLine = (text) => text.split("\n")[0].replace(/\*\*|^[\s*_]+|\s+$/g, "");

// The same holds with those that have ended, each with its comment's `body`, as it was while it stood, and `createdAt`.
export function everyWait(pr) {
  const all = [];
  let named = false;
  for (const { body, url, createdAt } of (pr.comments?.nodes ?? []).filter(mayDecide)) {
    const said = firstLine(String(body ?? ""));
    const id = url?.split("-").at(-1);
    if (/^waiting on/i.test(said)) all.push({ id, said, body, createdAt, ended: false });
    else if (/^no longer waiting( on|:|$)/i.test(said)) {
      const ended = body.match(/<!-- ouro-hold-ended: (\d+) -->/)?.[1];
      const on = all.filter((hold) => !hold.ended);
      if (ended && ended === id) {
        const was = body.slice(body.indexOf("<!-- ouro-hold-ended: ")).split("\n").filter((line) => line.startsWith(">")).map((line) => line.replace(/^> ?/, "")).join("\n");
        all.push({ id, said: firstLine(was), body: was, createdAt, ended: true });
      } else if (ended) on.filter((hold) => hold.id === ended).forEach((hold) => { hold.ended = true; });
      else if (on.length === 1 && !named) on[0].ended = true;
      named ||= Boolean(ended);
    }
  }
  return all;
}
