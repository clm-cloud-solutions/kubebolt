import { describe, expect, it } from 'vitest'
import { insightResourcePath, splitAtResource } from './insightResource'

describe('insightResourcePath', () => {
  it('routes a namespaced object to its detail page', () => {
    expect(insightResourcePath('Pod/demo/image-app-7d9f-x1')).toBe('/pods/demo/image-app-7d9f-x1')
    expect(insightResourcePath('Deployment/shop/store-frontend')).toBe('/deployments/shop/store-frontend')
  })

  it('uses the _ placeholder for a cluster-scoped object', () => {
    expect(insightResourcePath('Node/worker-1')).toBe('/nodes/_/worker-1')
  })

  it('returns null for a kind without a detail page or a malformed value', () => {
    expect(insightResourcePath('HelmRelease/argocd/argo')).toBeNull()
    expect(insightResourcePath('Pod')).toBeNull()
    expect(insightResourcePath('')).toBeNull()
    expect(insightResourcePath(undefined)).toBeNull()
  })
})

describe('splitAtResource', () => {
  it('finds the namespace/name the message names', () => {
    expect(
      splitAtResource('Container api in pod shop/api-7d9 is crash-looping with 4 restarts', 'Pod/shop/api-7d9'),
    ).toEqual({ before: 'Container api in pod ', name: 'shop/api-7d9', after: ' is crash-looping with 4 restarts' })
  })

  it('finds a cluster-scoped name, also at the end of a sentence', () => {
    expect(splitAtResource('Node worker-1 is NotReady.', 'Node/worker-1')).toEqual({
      before: 'Node ',
      name: 'worker-1',
      after: ' is NotReady.',
    })
    expect(splitAtResource('Memory pressure on worker-1.', 'Node/worker-1')?.name).toBe('worker-1')
  })

  it('never matches inside a longer name', () => {
    expect(splitAtResource('Deployment shop/api-v2 has 0 available replicas', 'Deployment/shop/api')).toBeNull()
    expect(splitAtResource('Node worker-10 is NotReady', 'Node/worker-1')).toBeNull()
  })

  it('takes the whole occurrence when a shorter one comes first', () => {
    expect(splitAtResource('After shop/api-v2, shop/api failed', 'Deployment/shop/api')).toEqual({
      before: 'After shop/api-v2, ',
      name: 'shop/api',
      after: ' failed',
    })
  })

  it('returns null when the message does not name the object', () => {
    expect(splitAtResource('3 namespaces have no NetworkPolicy', 'Namespace/shop')).toBeNull()
    expect(splitAtResource('anything', undefined)).toBeNull()
  })
})
