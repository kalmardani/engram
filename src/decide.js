// The hook decision table for one tool event (DEVELOPER.md, "Decision table,
// tool event in the hook"). The cases mirror the rows.

/**
 * @param {{disabled: boolean, duplicate: boolean, worthModel: boolean, mode: 'off'|'inline'|'background', embed: boolean, leaseHeld: boolean}} c
 * @returns {{row: number, action: 'ignore'|'noop'|'record', status: 'done'|'pending'|null, inline: boolean, spawn: boolean}}
 */
export function decideToolEvent(c) {
  if (c.disabled) return { row: 1, action: 'ignore', status: null, inline: false, spawn: false };
  if (c.duplicate) return { row: 2, action: 'noop', status: null, inline: false, spawn: false };
  if (!c.worthModel) {
    if (!c.embed) return { row: 3, action: 'record', status: 'done', inline: false, spawn: false };
    if (c.mode !== 'off' && !c.leaseHeld) return { row: 4, action: 'record', status: 'done', inline: false, spawn: true };
    return { row: 5, action: 'record', status: 'done', inline: false, spawn: false };
  }
  switch (c.mode) {
    case 'off':
      return { row: 6, action: 'record', status: 'pending', inline: false, spawn: false };
    case 'inline':
      return { row: 7, action: 'record', status: 'pending', inline: true, spawn: false };
    case 'background':
      return c.leaseHeld
        ? { row: 9, action: 'record', status: 'pending', inline: false, spawn: false }
        : { row: 8, action: 'record', status: 'pending', inline: false, spawn: true };
    default:
      throw new Error(`unknown compress mode ${c.mode}`);
  }
}
