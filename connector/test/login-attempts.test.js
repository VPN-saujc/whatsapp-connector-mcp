'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LoginAttempts } = require('../login-attempts');

test('distinct failed addresses remain bounded and cannot evict blocked addresses', () => {
  const limiter = new LoginAttempts({now:()=>0});
  for(let i=0;i<15;i++) assert.equal(limiter.allow('blocked'),true);
  assert.equal(limiter.allow('blocked'),false);
  for(let i=0;i<10000;i++) limiter.allow('synthetic-'+i);
  assert.equal(limiter.size,1024);
  assert.equal(limiter.allow('blocked'),false);
  assert.equal(limiter.allow('another'),false);
});
test('expiry frees old addresses without extending windows on retry', () => {
  let now=0;
  const limiter=new LoginAttempts({maxEntries:2,maxAttempts:1,windowMs:10,now:()=>now});
  assert.equal(limiter.allow('a'),true);
  now=5;assert.equal(limiter.allow('b'),true);
  now=9;assert.equal(limiter.allow('a'),false);
  now=10;assert.equal(limiter.allow('c'),true);
  assert.equal(limiter.size,2);
  assert.equal(limiter.allow('b'),false);
  now=15;assert.equal(limiter.allow('a'),true);
  now=30;assert.equal(limiter.allow('d'),true);
  assert.equal(limiter.size,1);
});
test('successful login releases its entry and permits the next window', () => {
  const limiter=new LoginAttempts({maxEntries:1,maxAttempts:1});
  assert.equal(limiter.allow('a'),true);
  limiter.delete('a');
  assert.equal(limiter.size,0);
  assert.equal(limiter.allow('b'),true);
});
