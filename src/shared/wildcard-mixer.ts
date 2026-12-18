import { isWildcardNote, parseDynamicPrompt } from './dynamic-prompts';
import { WILDCARD_PACKS } from './wildcard-packs';

/** Only manage top-level references; never rewrite choices or escaped literals. */
export function activeWildcardNames(prompt: string): Set<string> {
  return new Set(parseDynamicPrompt(prompt).nodes.flatMap(node => (node.kind === 'wildcard' ? [node.tag] : [])));
}

export function mixWildcardPrompt(prompt: string, enabled: ReadonlySet<string>, managed: ReadonlySet<string>): string {
  const nodes = parseDynamicPrompt(prompt).nodes;
  let result = prompt;
  for (const node of [...nodes].reverse()) {
    if (node.kind !== 'wildcard' || !managed.has(node.tag) || enabled.has(node.tag)) continue;
    let start = node.start,
      end = node.end;
    const following = /^\s*,\s*/.exec(result.slice(end));
    const preceding = /,\s*$/.exec(result.slice(0, start));
    if (following) end += following[0].length;
    else if (preceding) start -= preceding[0].length;
    result = result.slice(0, start) + result.slice(end);
  }
  const existing = activeWildcardNames(result);
  for (const name of enabled) if (!existing.has(name)) result += `${result.trim() ? ', ' : ''}__${name}__`;
  return result;
}

/**
 * A wildcard list the prompt does not use yet, picked at random. Newer models read sentences,
 * so they get the plain-English packs; other models get the tag packs. Your own lists fit both.
 */
export function randomWildcardName(
  prompt: string,
  saved: Record<string, string[]>,
  plain = false,
  random: () => number = Math.random,
): string | undefined {
  let used = new Set<string>();
  try {
    used = activeWildcardNames(prompt);
  } catch {
    /* A half-typed expression: nothing to skip yet. */
  }
  const packs = new Set(WILDCARD_PACKS.map(pack => pack.id));
  const names = [
    ...WILDCARD_PACKS.filter(pack => (pack.group === 'plain') === plain).map(pack => pack.id),
    ...Object.keys(saved)
      .filter(name => !name.startsWith('starter_') && !packs.has(name) && /^[A-Za-z0-9][A-Za-z0-9_./-]*$/.test(name))
      .sort(),
  ].filter(name => {
    if (used.has(name) || used.has('starter_' + name)) return false;
    const lines = saved['starter_' + name] ?? saved[name] ?? WILDCARD_PACKS.find(pack => pack.id === name)?.entries;
    return !!lines?.some(line => line.trim() && !isWildcardNote(line));
  });
  return names.length ? names[Math.min(names.length - 1, Math.floor(random() * names.length))] : undefined;
}
