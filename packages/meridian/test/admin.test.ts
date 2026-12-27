import { readFileSync } from 'node:fs'
import { format, inspect } from 'node:util'

import { afterEach, beforeEach, expect, expectTypeOf, it, vi } from 'vitest'

import { createAdminClient, type AdminClient } from '@gaussian-id/meridian/admin'

import type { components } from '../src/generated/admin'
import { withoutPrices, type WithoutPrices } from '../src/internal/cost-opacity'
import type { Result } from '../src/internal/errors'
import { describeEngine, describeFake, testEngine } from './support/engine'
import { createFakeAdmin } from './support/fake-admin'
import { engineError, envelope } from './support/fake-engine'

function admin(maxRetries = 0) {
  const engine = testEngine(createFakeAdmin())

  return { engine, ops: createAdminClient(engine.adminUrl, engine.integratorKey, { fetch: engine.fetch, maxRetries }) }
}

const unique = () => `sdk-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`

describeEngine('createAdminClient', () => {
  it('creates an organisation once per external reference; a retry returns the same one', async () => {
    const { ops } = admin()
    const reference = unique()

    const first = await ops.orgs.create({ name: 'SDK test', external_reference: reference })
    const again = await ops.orgs.create({ name: 'SDK test', external_reference: reference })
    const found = await ops.orgs.getByReference(reference)

    expect(first.error).toBeNull()
    expect(again.data).toEqual(first.data)
    expect(found.data).toEqual(first.data)
  })

  it('creates a project, issues a key whose secret comes back once, lists and revokes it', async () => {
    const { ops } = admin()
    const { data: org } = await ops.orgs.create({ name: 'SDK keys', external_reference: unique() })
    const { data: project } = await ops.projects.create(org!.id, { name: 'SDK project' })

    const issued = await ops.keys.create(org!.id, project!.id, {})
    const listed = await ops.keys.list(org!.id, project!.id)
    const revoked = await ops.keys.revoke(org!.id, project!.id, issued.data!.key_id)

    expect(issued.data!.api_key).toMatch(/^gmr_[0-9a-f]{64}$/)
    expect(JSON.stringify(listed.data)).not.toContain(issued.data!.api_key)
    expect(revoked).toEqual({ data: null, error: null })
  })

  it('sets a project model allowlist and BYOK credential without echoing the secret', async () => {
    const { engine, ops } = admin()
    const { data: org } = await ops.orgs.create({ name: 'SDK byok', external_reference: unique() })
    const { data: project } = await ops.projects.create(org!.id, { name: 'p' })

    const set = await ops.projectModels.put(org!.id, project!.id, { models: ['gemini-3.8-flash'] })

    const credential = await ops.providerCredentials.put(org!.id, 'gemini', {
      credential: 'test-credential-0000',
      policy: 'prefer'
    })

    expect(set.error).toBeNull()
    expect(JSON.stringify(credential.data)).not.toContain('test-credential-0000')
    expect(JSON.stringify(credential.error)).not.toContain('test-credential-0000')

    if (engine.fake) {
      expect(credential.error).toBeNull()
      expect(await ops.providerCredentials.delete(org!.id, 'gemini')).toEqual({ data: null, error: null })
    } else {
      // The local engine refuses to seal with no BYOK key: AdminError::Unavailable → service_unavailable 503
      expect(credential.error).toMatchObject({ code: 'service_unavailable', status: 503 })

      // Engine finding: the local engine has no GAUSSMERIDIAN_BYOK_KEY, so it cannot seal a credential and the put is
      // refused. Nothing was stored, so the delete is answered not_found (byok.rs delete: THROW when no row exists).
      expect(await ops.providerCredentials.delete(org!.id, 'gemini')).toMatchObject({
        error: { code: 'not_found', status: 404 }
      })
    }
  })

  it('answers not_found for an organisation outside its scope', async () => {
    const { ops } = admin()

    const { error } = await ops.orgs.get('org_does_not_exist')

    expect(error).toMatchObject({ code: 'not_found', status: 404 })
  })
})

describeEngine('createAdminClient refusals', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('refuses to run in a browser', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})
    const engine = testEngine()

    const { error } = await createAdminClient(engine.adminUrl, engine.integratorKey).orgs.list()

    expect(error?.message).toContain('server')
    expect(error?.message).not.toContain('createBrowserClient')
  })

  it('refuses an empty key and a relative URL as error values', async () => {
    const engine = testEngine()

    expect((await createAdminClient(engine.adminUrl, '').orgs.list()).error?.message).toContain('integrator key')
    expect((await createAdminClient('/admin', engine.integratorKey).keys.revoke('o', 'p', 'k')).error).not.toBeNull()
  })
})

const staff = { id: 'u1', name: 'Ada Lovelace' }
const added = { display_name: 'Lab', base_url: 'https://llm.example.com/v1', api_format: 'openai' } as const

// The IntegratorKey operations the client wraps (all but EXCLUDED_PRICE_OPERATIONS), each called once with sentinel arguments
const calls: Record<string, (ops: AdminClient) => Promise<Result<unknown>>> = {
  'POST /v1/orgs': ops => ops.orgs.create({ name: 'n' }),
  'GET /v1/orgs': ops => ops.orgs.list(),
  'GET /v1/orgs/{org}': ops => ops.orgs.get('o1'),
  'GET /v1/orgs/by-reference/{reference}': ops => ops.orgs.getByReference('r1'),
  'POST /v1/orgs/{org}/projects': ops => ops.projects.create('o1', { name: 'n' }),
  'GET /v1/orgs/{org}/projects': ops => ops.projects.list('o1'),
  'GET /v1/orgs/{org}/projects/{project}': ops => ops.projects.get('o1', 'p1'),
  'PATCH /v1/orgs/{org}/projects/{project}': ops => ops.projects.update('o1', 'p1', { name: 'n' }),
  'DELETE /v1/orgs/{org}/projects/{project}': ops => ops.projects.delete('o1', 'p1'),
  'POST /v1/orgs/{org}/projects/{project}/keys': ops => ops.keys.create('o1', 'p1'),
  'GET /v1/orgs/{org}/projects/{project}/keys': ops => ops.keys.list('o1', 'p1'),
  'DELETE /v1/orgs/{org}/projects/{project}/keys/{key}': ops => ops.keys.revoke('o1', 'p1', 'k1'),
  'GET /v1/orgs/{org}/provider-credentials': ops => ops.providerCredentials.list('o1'),
  'PUT /v1/orgs/{org}/provider-credentials/{provider}': ops =>
    ops.providerCredentials.put('o1', 'gemini', { credential: 'x' }),
  'DELETE /v1/orgs/{org}/provider-credentials/{provider}': ops => ops.providerCredentials.delete('o1', 'gemini'),
  'GET /v1/byok/providers': ops => ops.byokProviders.list(),
  'GET /v1/orgs/{org}/byok-policy': ops => ops.byokPolicy.get('o1'),
  'PUT /v1/orgs/{org}/byok-policy': ops => ops.byokPolicy.put('o1', { policy: 'require' }),
  'GET /v1/orgs/{org}/projects/{project}/byok-policy': ops => ops.projectByokPolicy.get('o1', 'p1'),
  'PUT /v1/orgs/{org}/projects/{project}/byok-policy': ops =>
    ops.projectByokPolicy.put('o1', 'p1', { policy: 'self_hosted_only' }),
  'GET /v1/orgs/{org}/provider-endpoints': ops => ops.providerEndpoints.list('o1'),
  'PUT /v1/orgs/{org}/provider-endpoints/{name}': ops =>
    ops.providerEndpoints.put('o1', 'lab', { base_url: 'https://llm.example.com/v1', models: [] }),
  'POST /v1/orgs/{org}/provider-endpoints/{name}/check': ops => ops.providerEndpoints.check('o1', 'lab'),
  'DELETE /v1/orgs/{org}/provider-endpoints/{name}': ops => ops.providerEndpoints.delete('o1', 'lab'),
  'GET /v1/orgs/{org}/projects/{project}/models': ops => ops.projectModels.get('o1', 'p1'),
  'PUT /v1/orgs/{org}/projects/{project}/models': ops => ops.projectModels.put('o1', 'p1', { models: [] }),
  'GET /v1/catalogue/models': ops => ops.models.list(),
  'GET /v1/catalogue/models/{model}': ops => ops.models.get('m1'),
  'GET /v1/analytics/usage': ops => ops.analytics.usage({ project_id: 'p1' }),
  'GET /v1/logs': ops => ops.logs.list({ project_id: 'p1' })
}

// Operations for the staff of whoever runs the engine (OP. STERNUM, item 6): what a model costs is what they look at
const staffCalls: Record<string, (ops: AdminClient) => Promise<Result<unknown>>> = {
  'GET /v1/admin/providers': ops => ops.providers.list(),
  'PATCH /v1/admin/providers/{provider}': ops => ops.providers.switch('cerebras', { enabled: false }, staff),
  'PUT /v1/admin/providers/{provider}/key': ops => ops.providers.setKey('cerebras', { key: 'test-key-0000' }, staff),
  'DELETE /v1/admin/providers/{provider}/key': ops => ops.providers.removeKey('cerebras', staff),
  'POST /v1/admin/providers': ops => ops.providers.add({ id: 'lab', ...added }, staff),
  'PUT /v1/admin/providers/{provider}': ops => ops.providers.change('lab', added, staff),
  'DELETE /v1/admin/providers/{provider}': ops => ops.providers.delete('lab', staff),
  'GET /v1/admin/providers/{provider}/models': ops => ops.providerModels.get('lab'),
  'POST /v1/admin/providers/{provider}/models/refresh': ops => ops.providerModels.refresh('lab', staff),
  'PUT /v1/admin/providers/{provider}/models': ops =>
    ops.providerModels.publish('lab', { catalogue_version: 1, models: [] }, staff),
  'GET /v1/admin/catalogue/import': ops => ops.catalogueImport.status(),
  'POST /v1/admin/catalogue/import': ops => ops.catalogueImport.preview(staff)
}

// D-27 / owner decision 10 Oct: the supplier-catalogue operations return only supplier prices, so the admin client
// does not wrap them at all; the billing service reads them from the engine's admin API directly.
const EXCLUDED_PRICE_OPERATIONS = ['GET /v1/catalogue', 'GET /v1/catalogue/{version}']

// Operator calls the admin client does not wrap (inventory, routing records, runtime, the model directory, and whether
// organisations may store provider keys)
const UNWRAPPED_OPERATIONS = [
  'GET /v1/inventory/{provider}',
  'GET /v1/inventory/{provider}/diff',
  'GET /v1/inventory/{provider}/history',
  'GET /v1/orgs/{org}/projects/{project}/model-directory',
  'GET /v1/admin/provider-settings',
  'PATCH /v1/admin/provider-settings',
  'GET /v1/routing-records/{request_id}',
  'GET /v1/runtime'
]

interface Spec {
  paths: Record<string, Record<string, { security?: Record<string, unknown>[] }>>
}

const spec = JSON.parse(readFileSync(new URL('../../../spec/meridian-admin.json', import.meta.url), 'utf8')) as Spec

const integratorOperations = Object.entries(spec.paths).flatMap(([path, methods]) =>
  Object.entries(methods)
    .filter(([, op]) => op.security?.some(scheme => 'IntegratorKey' in scheme))
    .map(([method]) => `${method.toUpperCase()} ${path}`)
)

/** The spec path template a concrete request path matches. */
function templateOf(method: string, pathname: string): string | undefined {
  return Object.keys(spec.paths)
    .filter(template => spec.paths[template]![method.toLowerCase()])
    .find(template => new RegExp(`^${template.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(pathname))
}

const jsonResponder = (payload: unknown, log?: string[]) =>
  (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const pathname = new URL(request.url).pathname

    log?.push(`${request.method} ${templateOf(request.method, pathname) ?? pathname}`)

    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

describeEngine('admin operations match the pinned spec', () => {
  it('wraps exactly the IntegratorKey operations, minus the excluded price and unwrapped operator ones', async () => {
    const engine = testEngine()
    const sent: string[] = []

    const ops = createAdminClient(engine.adminUrl, engine.integratorKey, {
      maxRetries: 0,
      fetch: jsonResponder({}, sent)
    })

    const all = { ...calls, ...staffCalls }

    for (const call of Object.values(all)) await call(ops)

    const wrapped = integratorOperations.filter(
      operation => !EXCLUDED_PRICE_OPERATIONS.includes(operation) && !UNWRAPPED_OPERATIONS.includes(operation)
    )

    // No method hides outside the table, and each call reached the route the spec declares
    const methodCount = Object.values(ops).reduce((sum, group: object) => sum + Object.keys(group).length, 0)

    expect(integratorOperations).toHaveLength(52)
    expect(
      [...EXCLUDED_PRICE_OPERATIONS, ...UNWRAPPED_OPERATIONS].every(operation =>
        integratorOperations.includes(operation)
      )
    ).toBe(true)

    // `catalogueImport.preview` and `.run` are one operation
    expect(methodCount).toBe(Object.keys(all).length + 1)
    expect(Object.keys(all).sort()).toEqual([...wrapped].sort())
    expect(sent.sort()).toEqual([...wrapped].sort())
  })

  it('has no supplier-catalogue methods', () => {
    const { ops } = admin()

    expect(ops).not.toHaveProperty('catalogue')
  })

  it('has no way to rename or delete an organisation', () => {
    const { ops } = admin()

    expect(Object.keys(ops.orgs).sort()).toEqual(['create', 'get', 'getByReference', 'list'])
  })
})

describeEngine('cost opacity (D-27)', () => {
  const priced = {
    cost_charged: 1,
    cost: 2,
    total_cost: 3,
    provider_cost: 4,
    keep: 'x',
    rows: [{ supplier_price: { input_per_million: 5 }, id: 'a', nested: { Price: 1, id: 'b' } }]
  }

  it('strips every cost or price key from every result but those of the staff operations', async () => {
    const engine = testEngine()

    const ops = createAdminClient(engine.adminUrl, engine.integratorKey, {
      maxRetries: 0,
      fetch: jsonResponder(priced)
    })

    for (const call of Object.values(calls)) {
      const { data, error } = await call(ops)

      if (data === null) continue
      expect(error).toBeNull()
      expect(JSON.stringify(data)).not.toMatch(/"[^"]*(cost|price)[^"]*"\s*:/i)
      expect(data).toMatchObject({ keep: 'x', rows: [{ id: 'a', nested: { id: 'b' } }] })
    }
  })

  it('strips nested per_million, recovery_rate and write_off_rate keys but keeps rate limits', () => {
    const reply = {
      id: 'o1',
      recovery_rate: 1,
      write_off_rate: 2,
      rate_limit_per_minute: 60,
      rows: [
        {
          input_per_million: 3,
          Output_Per_Million: 4,
          rate_limit_per_day: 5,
          deep: { cached_input_per_million: 6, ok: 7 }
        }
      ]
    }

    expect(withoutPrices(reply)).toEqual({
      id: 'o1',
      rate_limit_per_minute: 60,
      rows: [{ rate_limit_per_day: 5, deep: { ok: 7 } }]
    })
  })

  it('removes per_million and finance keys at the type level, and keeps rate limits', () => {
    type Reply = {
      input_per_million: number
      recovery_rate: number
      write_off_rate: number
      rate_limit_per_minute: number
      rows: { cached_input_per_million?: number | null; id: string }[]
    }

    expectTypeOf<WithoutPrices<Reply>>().toEqualTypeOf<{ rate_limit_per_minute: number; rows: { id: string }[] }>()
  })

  it('exports no admin result type with a cost, price, per_million or finance-rate key', () => {
    type Priced<T> = T extends readonly (infer U)[]
      ? Priced<U>
      : T extends object
        ? {
            [K in keyof T]-?:
              | (K extends string
                  ? Lowercase<K> extends
                      | `${string}cost${string}`
                      | `${string}price${string}`
                      | `${string}per_million${string}`
                      | 'recovery_rate'
                      | 'write_off_rate'
                    ? K
                    : never
                  : never)
              | Priced<T[K]>
          }[keyof T]
        : never

    type Data<F> = F extends (...args: never[]) => Promise<Result<infer D>> ? D : never

    type StaffGroup = 'providers' | 'providerModels' | 'catalogueImport'

    type Every = {
      [G in Exclude<keyof AdminClient, StaffGroup>]: {
        [M in keyof AdminClient[G]]: Priced<Data<AdminClient[G][M]>>
      }[keyof AdminClient[G]]
    }[Exclude<keyof AdminClient, StaffGroup>]

    // The walker finds the key in the generated type, so an empty result for the client is meaningful
    expectTypeOf<Priced<components['schemas']['LogRow']>>().toEqualTypeOf<
      'cost_charged' | 'supplier_cost_total' | 'supplier_cost_complete'
    >()
    expectTypeOf<Priced<components['schemas']['SupplierPriceResponse']>>().toEqualTypeOf<
      'input_per_million' | 'output_per_million' | 'cached_input_per_million'
    >()
    expectTypeOf<[Every]>().toEqualTypeOf<[never]>()
  })
})

describeFake('self-hosted endpoints and the BYOK policy', () => {
  it('registers, checks and removes an endpoint without echoing its key', async () => {
    const { engine, ops } = admin()
    const { data: org } = await ops.orgs.create({ name: 'SDK endpoints', external_reference: unique() })

    const put = await ops.providerEndpoints.put(org!.id, 'lab', {
      base_url: 'http://203.0.113.7:8000/v1',
      key: 'endpoint-secret-0000',
      models: ['llama3:8b'],
      api_format: 'anthropic',
      auth: { scheme: 'header', header_name: 'x-lab-key' },
      allow_http: true,
      updated_by: 'Ada Lovelace'
    })

    const listed = await ops.providerEndpoints.list(org!.id)
    const checked = await ops.providerEndpoints.check(org!.id, 'lab')
    const removed = await ops.providerEndpoints.delete(org!.id, 'lab')

    expect(put.error).toBeNull()
    expect(put.data).toMatchObject({
      endpoint: {
        name: 'lab',
        key_hint: '0000',
        models: ['llama3:8b'],
        api_format: 'anthropic',
        auth: { scheme: 'header', header_name: 'x-lab-key' },
        allow_http: true
      },
      warnings: ['unencrypted_http']
    })
    expect(put.data!.listed_models).toEqual(expect.any(Array))
    expect(listed.data).toMatchObject([{ name: 'lab', enabled: true, updated_by: 'Ada Lovelace' }])
    expect(checked.data).toMatchObject({ endpoint: { name: 'lab' } })
    expect(removed).toEqual({ data: null, error: null })
    expect(JSON.stringify([put, listed, checked])).not.toContain('endpoint-secret-0000')

    const sent = engine.fake!.requests.slice(-4).map(request => `${request.method} ${new URL(request.url).pathname}`)

    expect(sent).toEqual([
      `PUT /v1/orgs/${org!.id}/provider-endpoints/lab`,
      `GET /v1/orgs/${org!.id}/provider-endpoints`,
      `POST /v1/orgs/${org!.id}/provider-endpoints/lab/check`,
      `DELETE /v1/orgs/${org!.id}/provider-endpoints/lab`
    ])
  })

  it('answers an engine refusal as an error value', async () => {
    const { engine, ops } = admin()

    engine.fake!.next(engineError('endpoint_address_refused'), engineError('limit_reached'))

    const refused = await ops.providerEndpoints.put('o1', 'lab', { base_url: 'http://10.0.0.1/v1', models: [] })
    const full = await ops.providerEndpoints.put('o1', 'lab', { base_url: 'https://llm.example.com/v1', models: [] })

    expect(refused.error).toMatchObject({ code: 'endpoint_address_refused', status: 400 })
    expect(full.error).toMatchObject({ code: 'limit_reached', status: 409 })
  })

  it('lists the providers this engine takes a key for, in display order', async () => {
    const { ops } = admin()

    const { data, error } = await ops.byokProviders.list()

    expect(error).toBeNull()
    expect(data?.map(provider => provider.id)).toEqual(['openai', 'anthropic'])
    expect(data?.[0]).toEqual({
      id: 'openai',
      display_name: 'OpenAI',
      key_format_hint: 'sk-',
      docs_url: 'https://platform.openai.com/api-keys'
    })
  })

  it('reads and sets the BYOK policy', async () => {
    const { ops } = admin()
    const { data: org } = await ops.orgs.create({ name: 'SDK policy', external_reference: unique() })

    expect((await ops.byokPolicy.get(org!.id)).data).toEqual({ policy: 'prefer' })
    expect((await ops.byokPolicy.put(org!.id, { policy: 'require' })).data).toEqual({ policy: 'require' })
    expect((await ops.byokPolicy.get(org!.id)).data).toEqual({ policy: 'require' })
    expect((await ops.byokPolicy.put(org!.id, { policy: 'self_hosted_only' })).data).toEqual({
      policy: 'self_hosted_only'
    })
  })

  it('reads, overrides and clears a Project policy over the organisation default', async () => {
    const { ops } = admin()
    const { data: org } = await ops.orgs.create({ name: 'SDK project policy', external_reference: unique() })
    const { data: project } = await ops.projects.create(org!.id, { name: 'Production' })

    expect((await ops.projectByokPolicy.get(org!.id, project!.id)).data).toEqual({
      policy: null,
      effective: 'prefer',
      organisation_default: 'prefer'
    })
    await ops.byokPolicy.put(org!.id, { policy: 'self_hosted_only' })
    expect((await ops.projectByokPolicy.put(org!.id, project!.id, { policy: 'require' })).data).toEqual({
      policy: 'require',
      effective: 'require',
      organisation_default: 'self_hosted_only'
    })
    expect((await ops.projectByokPolicy.put(org!.id, project!.id, { policy: null })).data).toEqual({
      policy: null,
      effective: 'self_hosted_only',
      organisation_default: 'self_hosted_only'
    })
  })
})

describeFake('the catalogue import and the providers', () => {
  const cost = {
    input_micro_usd_per_million_tokens: 850_000,
    output_micro_usd_per_million_tokens: 1_200_000,
    cached_input_micro_usd_per_million_tokens: null
  }

  const imported = {
    published: false,
    catalogue_version: 2026101509,
    live: true,
    fingerprint: 'f'.repeat(64),
    ended_to_confirm: 41,
    providers: [{ provider: 'deepinfra', read_at: '2026-12-26T10:00:00Z', models: 93, error: null }],
    added: [],
    joined: [],
    repriced: [{ model: 'llama-3.3-70b', provider: 'deepinfra', before: cost, after: cost }],
    shortened: [{ model: 'claude-haiku-4-5', provider: 'deepinfra', before: 200_000, after: 64_000 }],
    left: [],
    withdrawn: [],
    kept: [],
    differing: [],
    skipped: []
  }

  it('previews with an empty body, imports what was previewed, and keeps the costs in the answer', async () => {
    const { engine, ops } = admin()

    engine.fake!.next({ json: imported }, { json: { ...imported, published: true } })

    const preview = await ops.catalogueImport.preview(staff)

    const run = await ops.catalogueImport.run(
      { catalogue_version: 2026101509, fingerprint: 'f'.repeat(64), ended: preview.data!.ended_to_confirm },
      staff
    )

    expect(preview).toEqual({ data: imported, error: null })
    expect(run.data?.published).toBe(true)
    expect(preview.data!.repriced[0]!.after.input_micro_usd_per_million_tokens).toBe(850_000)
    expect(await Promise.all(engine.fake!.requests.map(request => request.json()))).toEqual([
      {},
      { expected: { catalogue_version: 2026101509, fingerprint: 'f'.repeat(64), ended: 41 } }
    ])
  })

  it('types who serves a joined model now, and a provider that lists no reply limit', () => {
    type Preview = Extract<Awaited<ReturnType<AdminClient['catalogueImport']['preview']>>, { error: null }>['data']

    expectTypeOf<Preview['joined'][number]['served_by'][number]>().toEqualTypeOf<{
      provider: string
      added_provider: boolean
    }>()
    expectTypeOf<Preview['differing'][number]['listed']['max_output_tokens']>().toEqualTypeOf<number | null>()
  })

  it('names the acting person in two headers, the name percent-encoded', async () => {
    const { engine, ops } = admin()

    engine.fake!.next({ json: imported })
    await ops.catalogueImport.preview({ id: '5f0c', name: 'Zoë 日本' })
    const { headers } = engine.fake!.requests[0]!

    expect(headers.get('x-acting-person-id')).toBe('5f0c')
    expect(headers.get('x-acting-person-name')).toBe('Zo%C3%AB%20%E6%97%A5%E6%9C%AC')
  })

  it.each([
    { id: '', name: 'Ada' },
    { id: 'ü1', name: 'Ada' },
    { id: 'u1', name: ' ' },
    { id: 'u1', name: '\ud800' }
  ])('refuses the acting person %j without sending anything', async person => {
    const { engine, ops } = admin()

    const { error } = await ops.catalogueImport.preview(person)

    expect(error).toMatchObject({ code: 'invalid_request', type: 'client_error', retryable: false })
    expect(engine.fake!.requests).toHaveLength(0)
  })

  it('hands on why the engine refused an import', async () => {
    const { engine, ops } = admin()

    engine.fake!.next({
      status: 409,
      json: {
        error: {
          message: 'The lists changed.',
          type: 'invalid_request_error',
          code: 'conflict',
          request_id: 'req_1',
          details: { reason: 'lists_changed', models: ['llama-3.3-70b'], organisations: 2, projects: 1, hint: 'x' }
        }
      }
    })

    const { error } = await ops.catalogueImport.run({ catalogue_version: 1, fingerprint: 'f' }, staff)

    expect(error).toMatchObject({ code: 'conflict', status: 409 })
    expect(error?.details).toEqual({
      reason: 'lists_changed',
      models: ['llama-3.3-70b'],
      organisations: 2,
      projects: 1
    })
  })

  it.each([
    'lists_changed',
    ['lists_changed'],
    null,
    { reason: 7, models: ['a', 1], organisations: '2', projects: null }
  ])('keeps a refusal whose details are %j, without them', async details => {
    const { engine, ops } = admin()
    const { error: refusal } = envelope('conflict')

    engine.fake!.next({ status: 409, json: { error: { ...refusal, details } } })

    const { error } = await ops.catalogueImport.run({ catalogue_version: 1, fingerprint: 'f' }, staff)

    expect(error).toMatchObject({ code: 'conflict', status: 409 })
    expect(error).not.toHaveProperty('details')
  })

  it('asks what a switch would do without doing it, and answers what a delete left', async () => {
    const { engine, ops } = admin()

    engine.fake!.next(
      { json: { revision: 4, live: true, models_stopping: ['llama-3.3-70b'] } },
      { json: { revision: 5, live: false } }
    )

    const asked = await ops.providers.switch('cerebras', { enabled: false }, staff, { dryRun: true })
    const deleted = await ops.providers.delete('lab', staff)

    expect(asked.data?.models_stopping).toEqual(['llama-3.3-70b'])
    expect(new URL(engine.fake!.requests[0]!.url).search).toBe('?dry_run=true')
    expect(deleted).toEqual({ data: { revision: 5, live: false }, error: null })
  })
})

describeFake('admin path parameters', () => {
  it.each(['', '.', '..', '%2e%2E', '%2E.'])('rejects %j as a resource id without sending anything', async bad => {
    const { engine, ops } = admin()

    const results = [
      await ops.keys.revoke('o1', 'p1', bad),
      await ops.providerCredentials.delete('o1', bad),
      await ops.providerEndpoints.delete('o1', bad),
      await ops.providerEndpoints.check('o1', bad),
      await ops.projects.get('o1', bad),
      await ops.orgs.getByReference(bad)
    ]

    for (const { data, error } of results) {
      expect(data).toBeNull()
      expect(error).toMatchObject({ code: 'invalid_request', type: 'client_error', retryable: false })
    }

    expect(engine.fake!.requests).toHaveLength(0)
  })

  it('encodes a non-ASCII external reference', async () => {
    const { engine, ops } = admin()

    await ops.orgs.getByReference('kopi-ü-日本-😀')

    expect(new URL(engine.fake!.requests[0]!.url).pathname).toBe(
      '/v1/orgs/by-reference/kopi-%C3%BC-%E6%97%A5%E6%9C%AC-%F0%9F%98%80'
    )
  })
})

describeFake('admin transport behaviour', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('does not retry a key issue after the network failed', async () => {
    const { engine, ops } = admin(2)

    engine.fake!.next({ networkError: true })
    const pending = ops.keys.create('o1', 'p1')

    await vi.runAllTimersAsync()

    expect((await pending).error).toMatchObject({ code: 'network_error' })
    expect(engine.fake!.requests).toHaveLength(1)
  })

  it.each([{ networkError: true }, engineError('service_unavailable')])(
    'sends an import once, whatever comes back',
    async answer => {
      const { engine, ops } = admin(2)

      engine.fake!.next(answer)
      const pending = ops.catalogueImport.run({ catalogue_version: 1, fingerprint: 'f' }, staff)

      await vi.runAllTimersAsync()

      expect((await pending).error).not.toBeNull()
      expect(engine.fake!.requests).toHaveLength(1)
    }
  )

  it.each(['service_unavailable', 'upstream_unavailable'])('does not retry a project create on %s', async code => {
    const { engine, ops } = admin(2)

    engine.fake!.next(engineError(code))
    const pending = ops.projects.create('o1', { name: 'n' })

    await vi.runAllTimersAsync()

    expect((await pending).error?.code).toBe(code)
    expect(engine.fake!.requests).toHaveLength(1)
  })

  it('still retries a rate limit on a non-idempotent call: the request never ran', async () => {
    const { engine, ops } = admin(2)

    engine.fake!.next(engineError('rate_limited'))
    const pending = ops.keys.create('o1', 'p1')

    await vi.runAllTimersAsync()
    await pending

    expect(engine.fake!.requests).toHaveLength(2)
  })

  it('retries reads, and sends a replacing write once after the network failed (writes retry only on rate_limited)', async () => {
    const { engine, ops } = admin(2)

    engine.fake!.next(engineError('service_unavailable'), engineError('service_unavailable'))
    const read = ops.orgs.list()

    await vi.runAllTimersAsync()

    expect((await read).error).toBeNull()
    expect(engine.fake!.requests).toHaveLength(3)

    engine.fake!.next({ networkError: true })
    const write = ops.projectModels.put('o1', 'p1', { models: [] })

    await vi.runAllTimersAsync()
    expect((await write).error?.code).toBe('network_error')
    expect(engine.fake!.requests).toHaveLength(4)
  })

  it('retries organisation create only when an external reference makes it idempotent', async () => {
    const withReference = admin(2)

    withReference.engine.fake!.next({ networkError: true })
    const first = withReference.ops.orgs.create({ name: 'n', external_reference: 'ref-1' })

    await vi.runAllTimersAsync()
    expect((await first).error).toBeNull()
    expect(withReference.engine.fake!.requests).toHaveLength(2)

    const without = admin(2)

    without.engine.fake!.next({ networkError: true })
    const second = without.ops.orgs.create({ name: 'n' })

    await vi.runAllTimersAsync()
    expect((await second).error?.code).toBe('network_error')
    expect(without.engine.fake!.requests).toHaveLength(1)
  })

  it('sends the integrator key as a bearer token and no idempotency header', async () => {
    const { engine, ops } = admin()

    await ops.orgs.create({ name: 'n', external_reference: 'ref-2' })
    const [request] = engine.fake!.requests

    expect(request!.headers.get('authorization')).toBe(`Bearer ${engine.integratorKey}`)
    expect(request!.headers.get('idempotency-key')).toBeNull()
  })

  it('encodes every path parameter', async () => {
    const { engine, ops } = admin()

    await ops.orgs.getByReference('a/b?c=d#e f')
    await ops.projects.get('o/1', 'p?1')

    const urls = engine.fake!.requests.map(request => new URL(request.url))

    expect(urls[0]!.pathname).toBe('/v1/orgs/by-reference/a%2Fb%3Fc%3Dd%23e%20f')
    expect(urls[0]!.search).toBe('')
    expect(urls[1]!.pathname).toBe('/v1/orgs/o%2F1/projects/p%3F1')
  })

  it('encodes the query in one place and leaves undefined values out', async () => {
    const { engine, ops } = admin()

    await ops.logs.list({ project_id: 'p&1', page_size: 20, cursor: undefined })

    const url = new URL(engine.fake!.requests[0]!.url)

    expect(url.pathname).toBe('/v1/logs')
    expect(url.search).toBe('?project_id=p%261&page_size=20')
  })

  it('returns the key-issue secret once in data and logs nothing', async () => {
    const { ops } = admin()
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(name => vi.spyOn(console, name))
    const { data: org } = await ops.orgs.create({ name: 'n', external_reference: 'ref-3' })
    const { data: project } = await ops.projects.create(org!.id, { name: 'p' })

    const { data } = await ops.keys.create(org!.id, project!.id)

    expect(data?.api_key).toEqual(expect.any(String))
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
    vi.restoreAllMocks()
  })

  it('hides the issued key from inspection and logging, and keeps it in JSON, spreads and the field', async () => {
    const { ops } = admin()
    const { data: org } = await ops.orgs.create({ name: 'n', external_reference: 'ref-4' })
    const { data: project } = await ops.projects.create(org!.id, { name: 'p' })

    const result = await ops.keys.create(org!.id, project!.id)
    const key = result.data!.api_key

    // [1] Hidden: util.inspect and console.log's formatting, nested in the result too, and Deno's console
    for (const shown of [
      inspect(result.data),
      inspect(result, { depth: 5 }),
      format(result.data),
      format('%o', result)
    ]) {
      expect(shown).not.toContain(key)
      expect(shown).toContain('[redacted]')
    }

    const deno = (result.data as unknown as Record<symbol, (i: typeof inspect, o: object) => string>)[
      Symbol.for('Deno.customInspect')
    ]!

    expect(deno(inspect, {})).not.toContain(key)

    // [2] Kept, on purpose: a plain field (no getter), JSON, a spread, and no extra enumerable member
    expect(Object.getOwnPropertyDescriptor(result.data, 'api_key')).toMatchObject({ value: key, enumerable: true })
    expect(JSON.parse(JSON.stringify(result.data)).api_key).toBe(key)
    expect({ ...result.data }.api_key).toBe(key)
    expect(Object.keys({ ...result.data })).toEqual(Object.keys(result.data!))
  })
})
