import test from 'node:test'
import assert from 'node:assert/strict'
import { toCents, fromCents, pctOf, centsEqual } from '../lib/money.js'

test('toCents 解析两位小数字符串', () => {
  assert.equal(toCents('199.00'), 19900)
  assert.equal(toCents('0.01'), 1)
  assert.equal(toCents('199'), 19900)
  assert.equal(toCents('199.5'), 19950)
  assert.equal(toCents(199), 19900)
})

test('toCents 拒绝非法输入', () => {
  assert.equal(toCents('abc'), null)
  assert.equal(toCents(''), null)
  assert.equal(toCents('-1'), null)
  assert.equal(toCents('1.234'), null)
  assert.equal(toCents(NaN), null)
  assert.equal(toCents(null), null)
})

test('fromCents 还原两位小数', () => {
  assert.equal(fromCents(19900), '199.00')
  assert.equal(fromCents(5), '0.05')
  assert.equal(fromCents(0), '0.00')
})

test('pctOf 四舍五入到分', () => {
  assert.equal(pctOf(39800, 5), 1990)
  assert.equal(pctOf(199, 10), 20)
  assert.equal(pctOf(1, 10), 0)
})

test('centsEqual', () => {
  assert.ok(centsEqual(19900, 19900.4))
  assert.ok(!centsEqual(19900, 19901))
})
