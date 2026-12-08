import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const sql = readFileSync(
  join(
    process.cwd(),
    'supabase',
    'migrations',
    '073_team_inbox_invite_email.sql'
  ),
  'utf8'
);

describe('073_team_inbox_invite_email migration', () => {
  it('adds the invited_email column to account_invitations', () => {
    expect(sql).toMatch(
      /alter\s+table\s+(?:public\.)?account_invitations\s+add\s+column\s+if\s+not\s+exists\s+invited_email\s+text/i
    );
  });

  it('adds no new table, so the redeem_invitation guard needs no update', () => {
    expect(sql).not.toMatch(/create\s+table/i);
    expect(sql).not.toMatch(
      /create\s+or\s+replace\s+function\s+public\.redeem_invitation/i
    );
  });
});
