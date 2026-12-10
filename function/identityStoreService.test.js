import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals'
import { Buffer } from 'node:buffer'
import { performance } from 'node:perf_hooks'
import { setTimeout } from 'node:timers/promises'
import * as identitystore from '@aws-sdk/client-identitystore'
import {
  IdentityStoreService,
  paceIdentityStoreRequests,
} from './identityStoreService.js'

const originalEnv = process.env

const createClient = (responses, requestDelayMs = 0) => {
  const requestTimes = []
  const handle = jest.fn(async () => {
    requestTimes.push(performance.now())
    if (requestDelayMs > 0) {
      await setTimeout(requestDelayMs)
    }
    const { statusCode = 200, body } = responses.shift()
    return {
      response: {
        statusCode,
        headers: { 'content-type': 'application/x-amz-json-1.1' },
        body: Buffer.from(JSON.stringify(body)),
      },
    }
  })
  const client = new identitystore.IdentitystoreClient({
    region: 'eu-west-2',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    maxAttempts: 5,
    retryMode: 'standard',
    requestHandler: { handle },
  })
  paceIdentityStoreRequests(client)
  return { client, handle, requestTimes }
}

describe('Identity Store request pacing', () => {
  beforeEach(() => {
    process.env = {
      ...originalEnv,
      SSO_IDENTITY_STORE_ID: 'd-1234567890',
      SSO_EMAIL_SUFFIX: '@example.com',
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
    process.env = originalEnv
  })

  it('spaces every group, user, and membership page by at least 100ms', async () => {
    const { client, handle, requestTimes } = createClient([
      { body: { Groups: [], NextToken: 'next-group-page' } },
      { body: { Groups: [] } },
      { body: { Users: [], NextToken: 'next-user-page' } },
      { body: { Users: [] } },
      {
        body: {
          GroupMemberships: [
            { MemberId: { UserId: 'user-1' }, MembershipId: 'membership-1' },
          ],
          NextToken: 'next-membership-page',
        },
      },
      {
        body: {
          GroupMemberships: [
            { MemberId: { UserId: 'user-2' }, MembershipId: 'membership-2' },
          ],
        },
      },
    ])
    const service = new IdentityStoreService(client, identitystore, false)
    const result = (async () => {
      await service.getIdentityStoreGroups()
      await service.getIdentityStoreUsers()
      return service.getIdentityStoreGroupMemberships('group-1')
    })()

    await expect(result).resolves.toEqual([
      { userId: 'user-1', membershipId: 'membership-1' },
      { userId: 'user-2', membershipId: 'membership-2' },
    ])
    expect(handle).toHaveBeenCalledTimes(6)
    for (let i = 1; i < requestTimes.length; i++) {
      expect(requestTimes[i] - requestTimes[i - 1]).toBeGreaterThanOrEqual(100)
    }
    const requests = handle.mock.calls.map(([request]) =>
      JSON.parse(request.body),
    )
    expect(requests[1].NextToken).toBe('next-group-page')
    expect(requests[3].NextToken).toBe('next-user-page')
    expect(requests[4].MaxResults).toBe(100)
    expect(requests[5].NextToken).toBe('next-membership-page')
    client.destroy()
  })

  it('overlaps request latency with pacing instead of waiting after responses', async () => {
    const { client, handle, requestTimes } = createClient(
      [{ body: { GroupId: 'group-1' } }, { body: {} }],
      150,
    )
    const service = new IdentityStoreService(client, identitystore, false)

    await service.createGroup('test-group')
    await service.deleteGroup('group-1', 'test-group')

    expect(handle).toHaveBeenCalledTimes(2)
    expect(requestTimes[1] - requestTimes[0]).toBeLessThan(225)
    client.destroy()
  })

  it('paces SDK retry attempts and propagates throttling after five total attempts', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0)
    const { client, handle, requestTimes } = createClient(
      Array.from({ length: 5 }, () => ({
        statusCode: 400,
        body: { __type: 'ThrottlingException', message: 'Rate exceeded' },
      })),
    )
    const service = new IdentityStoreService(client, identitystore, false)
    const result = expect(
      service.getIdentityStoreGroupMemberships('group-1'),
    ).rejects.toMatchObject({
      name: 'ThrottlingException',
      $metadata: { attempts: 5 },
    })

    await result

    expect(handle).toHaveBeenCalledTimes(5)
    for (let i = 1; i < requestTimes.length; i++) {
      expect(requestTimes[i] - requestTimes[i - 1]).toBeGreaterThanOrEqual(100)
    }
    client.destroy()
  })

  it('recovers from throttling and paces subsequent mutations', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0)
    const { client, handle, requestTimes } = createClient([
      {
        statusCode: 400,
        body: { __type: 'ThrottlingException', message: 'Rate exceeded' },
      },
      { body: { GroupId: 'group-1', IdentityStoreId: 'd-1234567890' } },
      { body: {} },
    ])
    const service = new IdentityStoreService(client, identitystore, false)

    await expect(service.createGroup('test-group')).resolves.toMatchObject({
      GroupId: 'group-1',
      $metadata: { attempts: 2 },
    })
    await service.deleteGroup('group-1', 'test-group')

    expect(handle).toHaveBeenCalledTimes(3)
    for (let i = 1; i < requestTimes.length; i++) {
      expect(requestTimes[i] - requestTimes[i - 1]).toBeGreaterThanOrEqual(100)
    }
    client.destroy()
  })

  it('does not retry non-retryable failures', async () => {
    const { client, handle } = createClient([
      {
        statusCode: 400,
        body: { __type: 'AccessDeniedException', message: 'Access denied' },
      },
    ])
    const service = new IdentityStoreService(client, identitystore, false)
    const result = expect(
      service.getIdentityStoreGroupMemberships('group-1'),
    ).rejects.toMatchObject({ name: 'AccessDeniedException' })

    await result

    expect(handle).toHaveBeenCalledTimes(1)
    client.destroy()
  })
})

describe('Identity Store mutation safeguards', () => {
  it('keeps dry-run writes and Entra deletions disabled', async () => {
    const client = { send: jest.fn() }
    const dryRun = new IdentityStoreService(client, identitystore, true)
    await dryRun.createGroup('group')
    await dryRun.deleteGroup('group-id', 'group')
    await dryRun.createUser('user')
    await dryRun.deleteUser('user-id', [])
    await dryRun.createGroupMembership('group-id', 'user-id')
    await dryRun.deleteGroupMembership('membership-id')

    const live = new IdentityStoreService(client, identitystore, false)
    await live.deleteGroup('group-id', 'azure-aws-sso-protected')
    await live.deleteUser('user-id', [
      { Type: 'EntraId', Value: 'protected@example.com' },
    ])

    expect(client.send).not.toHaveBeenCalled()
  })
})
