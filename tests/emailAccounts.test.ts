import { describe, it, expect } from 'vitest'
import { loadEmailAccounts } from '../src/accounts.config.js'
import {
  EmailAccountStore,
  validateEmailAccount,
  clientForAccount,
  DENYLISTED_SECRETS
} from '../src/services/email/accounts.js'
import type { EmailAccountConfig } from '../src/services/email/types.js'

// ─── Synthetic fixtures ──────────────────────────────────────────────
// SYNTHETIC, TEST-ONLY credentials. These are not real secrets and must
// never be used anywhere but this file. Each is 32+ varied characters and
// DIFFERENT per account, so a mutation that drops the cross-account
// duplicate check or the strength check cannot pass by accident
// (SYN-MUT-28-1).
const FIXTURE_TOKEN_A = 'aT9xR4mK7nQ2vL5jW8pY6cB3fH1gD0eZ'
const FIXTURE_SECRET_A = 'sA7kX2mNpQ4vR6jL8cY1bT3fH5gD0eWq'
const FIXTURE_TOKEN_B = 'bT3xR8mK5nQ9vL2jW7pY4cB6fH0gD1eY'
const FIXTURE_SECRET_B = 'sB4kX6mN1pQ8vR3jL9cY2bT7fH5gD0eX'
const FIXTURE_TOKEN_C = 'cT5xR1mK9nQ3vL7jW2pY8cB4fH6gD0eV'
const FIXTURE_SECRET_C = 'sC8kX3mN5pQ1vR9jL4cY7bT2fH6gD0eU'

/** Build the four required vars for one account key. Never mutates process.env. */
function accountEnv(
  seg: string,
  opts: { subdomain?: string; email?: string; token?: string; secret?: string } = {}
): Record<string, string> {
  return {
    [`EMAIL_${seg}_ZENDESK_SUBDOMAIN`]: opts.subdomain ?? `sub-${seg.toLowerCase().replace(/_/g, '-')}`,
    [`EMAIL_${seg}_ZENDESK_EMAIL`]: opts.email ?? `agent-${seg.toLowerCase()}@example.test`,
    [`EMAIL_${seg}_ZENDESK_API_TOKEN`]: opts.token ?? FIXTURE_TOKEN_A,
    [`EMAIL_${seg}_ZENDESK_WEBHOOK_SECRET`]: opts.secret ?? FIXTURE_SECRET_A,
  }
}

function makeAccount(overrides: Partial<EmailAccountConfig> = {}): EmailAccountConfig {
  return {
    key: 'acct-a',
    name: 'Account A',
    auth: { type: 'api_token' },
    zendesk: {
      subdomain: 'sub-a',
      email: 'agent-a@example.test',
      apiToken: FIXTURE_TOKEN_A,
      webhookSecret: FIXTURE_SECRET_A,
    },
    ...overrides,
  }
}

describe('loadEmailAccounts — absent / empty EMAIL_ACCOUNTS', () => {
  it('returns an empty array when EMAIL_ACCOUNTS is unset', () => {
    expect(loadEmailAccounts({})).toEqual([])
  })

  it('returns an empty array when EMAIL_ACCOUNTS is empty', () => {
    expect(loadEmailAccounts({ EMAIL_ACCOUNTS: '' })).toEqual([])
  })

  it('returns an empty array when EMAIL_ACCOUNTS is all whitespace', () => {
    expect(loadEmailAccounts({ EMAIL_ACCOUNTS: '   ' })).toEqual([])
  })

  it('returns an empty array for a list of only separators', () => {
    expect(loadEmailAccounts({ EMAIL_ACCOUNTS: ' , , ' })).toEqual([])
  })

  it('does not throw when EMAIL_* vars exist but EMAIL_ACCOUNTS is unset', () => {
    expect(loadEmailAccounts({ ...accountEnv('ACCT_A') })).toEqual([])
  })
})

describe('loadEmailAccounts — key list handling', () => {
  it('ignores EMAIL_<SEG>_* variables for keys not listed in EMAIL_ACCOUNTS', () => {
    const accounts = loadEmailAccounts({
      EMAIL_ACCOUNTS: 'acct-a',
      ...accountEnv('ACCT_A'),
      ...accountEnv('ACCT_B', { token: FIXTURE_TOKEN_B, secret: FIXTURE_SECRET_B }),
    })
    expect(accounts).toHaveLength(1)
    expect(accounts[0].key).toBe('acct-a')
  })

  it('derives the env segment by uppercasing the key and replacing non-alphanumerics', () => {
    // key `acct-a` must read EMAIL_ACCT_A_* — the hyphen becomes an underscore
    const accounts = loadEmailAccounts({
      EMAIL_ACCOUNTS: 'acct-a',
      ...accountEnv('ACCT_A', { subdomain: 'read-from-underscore-segment' }),
      EMAIL_ACCT_A_NAME: 'Segment Derived',
    })
    expect(accounts[0].zendesk.subdomain).toBe('read-from-underscore-segment')
    expect(accounts[0].name).toBe('Segment Derived')
  })

  it('trims whitespace around keys', () => {
    const accounts = loadEmailAccounts({
      EMAIL_ACCOUNTS: ' acct-a , acct-b ',
      ...accountEnv('ACCT_A'),
      ...accountEnv('ACCT_B', { token: FIXTURE_TOKEN_B, secret: FIXTURE_SECRET_B }),
    })
    expect(accounts.map(a => a.key)).toEqual(['acct-a', 'acct-b'])
  })

  it('throws on a duplicate key compared case-insensitively', () => {
    expect(() => loadEmailAccounts({
      EMAIL_ACCOUNTS: 'acct-a,ACCT-A',
      ...accountEnv('ACCT_A'),
    })).toThrow(/[Dd]uplicate/)
  })

  it('throws on a key with characters outside [a-z0-9-]', () => {
    expect(() => loadEmailAccounts({ EMAIL_ACCOUNTS: 'acct a!' })).toThrow(/EMAIL_ACCOUNTS/)
  })
})

describe('loadEmailAccounts — required variables', () => {
  const required = [
    'EMAIL_ACCT_A_ZENDESK_SUBDOMAIN',
    'EMAIL_ACCT_A_ZENDESK_EMAIL',
    'EMAIL_ACCT_A_ZENDESK_API_TOKEN',
    'EMAIL_ACCT_A_ZENDESK_WEBHOOK_SECRET',
  ]

  for (const name of required) {
    it(`throws naming ${name} when it is missing`, () => {
      const env: Record<string, string | undefined> = {
        EMAIL_ACCOUNTS: 'acct-a',
        ...accountEnv('ACCT_A'),
      }
      delete env[name]
      expect(() => loadEmailAccounts(env)).toThrow(name)
    })
  }
})

describe('loadEmailAccounts — name and auth type', () => {
  it('defaults name to the key', () => {
    const accounts = loadEmailAccounts({ EMAIL_ACCOUNTS: 'acct-a', ...accountEnv('ACCT_A') })
    expect(accounts[0].name).toBe('acct-a')
  })

  it('reads EMAIL_<SEG>_NAME when present', () => {
    const accounts = loadEmailAccounts({
      EMAIL_ACCOUNTS: 'acct-a',
      ...accountEnv('ACCT_A'),
      EMAIL_ACCT_A_NAME: 'Operator Supplied Name',
    })
    expect(accounts[0].name).toBe('Operator Supplied Name')
  })

  it("defaults auth type to 'api_token'", () => {
    const accounts = loadEmailAccounts({ EMAIL_ACCOUNTS: 'acct-a', ...accountEnv('ACCT_A') })
    expect(accounts[0].auth).toEqual({ type: 'api_token' })
  })

  it('accepts an explicit api_token auth type', () => {
    const accounts = loadEmailAccounts({
      EMAIL_ACCOUNTS: 'acct-a',
      ...accountEnv('ACCT_A'),
      EMAIL_ACCT_A_AUTH_TYPE: 'api_token',
    })
    expect(accounts[0].auth).toEqual({ type: 'api_token' })
  })

  it('throws naming the account key on an unsupported auth type', () => {
    expect(() => loadEmailAccounts({
      EMAIL_ACCOUNTS: 'acct-a',
      ...accountEnv('ACCT_A'),
      EMAIL_ACCT_A_AUTH_TYPE: 'saml',
    })).toThrow(/acct-a/)
  })
})

describe('loadEmailAccounts — three-account launch shape', () => {
  const env = {
    EMAIL_ACCOUNTS: 'acct-a,acct-b,acct-c',
    ...accountEnv('ACCT_A'),
    ...accountEnv('ACCT_B', { token: FIXTURE_TOKEN_B, secret: FIXTURE_SECRET_B }),
    ...accountEnv('ACCT_C', { token: FIXTURE_TOKEN_C, secret: FIXTURE_SECRET_C }),
  }

  it('produces three accounts with keys exactly as given', () => {
    const accounts = loadEmailAccounts(env)
    expect(accounts.map(a => a.key)).toEqual(['acct-a', 'acct-b', 'acct-c'])
  })

  it('produces a store of size 3 that resolves each key', () => {
    const store = new EmailAccountStore(loadEmailAccounts(env))
    expect(store.size).toBe(3)
    expect(store.get('acct-b')?.zendesk.apiToken).toBe(FIXTURE_TOKEN_B)
  })
})

describe('validateEmailAccount', () => {
  it('accepts a valid account', () => {
    expect(() => validateEmailAccount(makeAccount())).not.toThrow()
  })

  it('throws when key is missing', () => {
    expect(() => validateEmailAccount(makeAccount({ key: '' }))).toThrow(/key/)
  })

  it('throws when name is missing', () => {
    expect(() => validateEmailAccount(makeAccount({ name: '' }))).toThrow(/name/)
  })

  it('throws when auth.type is missing', () => {
    expect(() => validateEmailAccount(makeAccount({ auth: {} as never }))).toThrow(/auth\.type/)
  })

  it('throws naming each missing zendesk field', () => {
    expect(() => validateEmailAccount(makeAccount({
      zendesk: { subdomain: '', email: '', apiToken: '', webhookSecret: '' },
    }))).toThrow(/zendesk\.subdomain/)
  })

  it('throws on an invalid zendesk subdomain', () => {
    expect(() => validateEmailAccount(makeAccount({
      zendesk: { ...makeAccount().zendesk, subdomain: 'bad subdomain/../x' },
    }))).toThrow(/subdomain/)
  })

  it('throws on an api token shorter than 32 characters', () => {
    expect(() => validateEmailAccount(makeAccount({
      zendesk: { ...makeAccount().zendesk, apiToken: 'short-token' },
    }))).toThrow(/at least 32 characters/)
  })

  it('throws on a webhook secret shorter than 32 characters', () => {
    expect(() => validateEmailAccount(makeAccount({
      zendesk: { ...makeAccount().zendesk, webhookSecret: 'short-secret' },
    }))).toThrow(/at least 32 characters/)
  })

  it('throws on a secret made of one repeated character', () => {
    expect(() => validateEmailAccount(makeAccount({
      zendesk: { ...makeAccount().zendesk, webhookSecret: 'a'.repeat(40) },
    }))).toThrow(/repeated character/)
  })

  it("labels errors as 'email account config', not 'tenant config'", () => {
    expect(() => validateEmailAccount(makeAccount({
      zendesk: { ...makeAccount().zendesk, webhookSecret: 'short' },
    }))).toThrow(/email account config/)
  })

  it("rejects Zendesk's public static webhook test secret by literal value", () => {
    const staticTestSecret = 'dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ=='
    // 44 characters — long enough to pass the length check, which is why it
    // needs an explicit denylist entry.
    expect(staticTestSecret.length).toBe(44)
    expect(DENYLISTED_SECRETS).toContain(staticTestSecret)
    expect(() => validateEmailAccount(makeAccount({
      zendesk: { ...makeAccount().zendesk, webhookSecret: staticTestSecret },
    }))).toThrow(/denylist/i)
  })

  it('rejects the denylisted value used as an api token too', () => {
    expect(() => validateEmailAccount(makeAccount({
      zendesk: { ...makeAccount().zendesk, apiToken: 'dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==' },
    }))).toThrow(/denylist/i)
  })
})

describe('EmailAccountStore', () => {
  it('constructs from an empty array with size 0', () => {
    const store = new EmailAccountStore([])
    expect(store.size).toBe(0)
    expect(store.get('anything')).toBeNull()
  })

  it('returns null for an unknown key', () => {
    const store = new EmailAccountStore([makeAccount()])
    expect(store.get('nope')).toBeNull()
  })

  it('looks up keys trimmed and case-insensitively', () => {
    const store = new EmailAccountStore([makeAccount()])
    expect(store.get('  ACCT-A  ')?.key).toBe('acct-a')
  })

  it('validates every account at construction', () => {
    expect(() => new EmailAccountStore([makeAccount({
      zendesk: { ...makeAccount().zendesk, webhookSecret: 'weak' },
    })])).toThrow(/at least 32 characters/)
  })

  it('throws on a duplicate key compared case-insensitively', () => {
    expect(() => new EmailAccountStore([
      makeAccount(),
      makeAccount({
        key: 'ACCT-A',
        zendesk: {
          subdomain: 'sub-b', email: 'b@example.test',
          apiToken: FIXTURE_TOKEN_B, webhookSecret: FIXTURE_SECRET_B,
        },
      }),
    ])).toThrow(/[Dd]uplicate.*key/)
  })

  it('throws when two accounts share an api token', () => {
    expect(() => new EmailAccountStore([
      makeAccount(),
      makeAccount({
        key: 'acct-b',
        zendesk: {
          subdomain: 'sub-b', email: 'b@example.test',
          apiToken: FIXTURE_TOKEN_A, webhookSecret: FIXTURE_SECRET_B,
        },
      }),
    ])).toThrow(/[Dd]uplicate.*apiToken/)
  })

  it('throws when two accounts share a webhook secret', () => {
    expect(() => new EmailAccountStore([
      makeAccount(),
      makeAccount({
        key: 'acct-b',
        zendesk: {
          subdomain: 'sub-b', email: 'b@example.test',
          apiToken: FIXTURE_TOKEN_B, webhookSecret: FIXTURE_SECRET_A,
        },
      }),
    ])).toThrow(/[Dd]uplicate.*webhookSecret/)
  })

  it('throws when two accounts share a Zendesk subdomain', () => {
    expect(() => new EmailAccountStore([
      makeAccount(),
      makeAccount({
        key: 'acct-b',
        zendesk: {
          subdomain: 'sub-a', email: 'b@example.test',
          apiToken: FIXTURE_TOKEN_B, webhookSecret: FIXTURE_SECRET_B,
        },
      }),
    ])).toThrow(/[Dd]uplicate.*subdomain/)
  })
})

describe('clientForAccount — auth provider seam', () => {
  it('builds an api-token client for the api_token auth type', () => {
    const client = clientForAccount(makeAccount())
    expect(client.baseUrl).toBe('https://sub-a.zendesk.com/api/v2')
    expect(Buffer.from(client.auth, 'base64').toString()).toBe(
      `agent-a@example.test/token:${FIXTURE_TOKEN_A}`
    )
  })

  it('throws an explicit unsupported-auth-type error for anything else', () => {
    expect(() => clientForAccount(makeAccount({ auth: { type: 'oauth' } })))
      .toThrow(/unsupported auth type/i)
  })
})
