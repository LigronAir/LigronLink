import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeReceivers } from '../src/api/devicesGet.js';

test('resume las mismas cajas que se entregan al operador sin otra consulta D1', () => {
  const rows = [
    {state:'FREE',last_update:'2026-12-10 10:00:00'},
    {state:'BUSY',last_update:'2026-12-10 10:03:00'},
    {state:'RESERVED',last_update:'2026-12-10 10:02:00'},
    {state:'OFFLINE',last_update:null},
    {state:'ARMING',last_update:'2026-12-10 10:01:00'}
  ];
  assert.deepEqual(summarizeReceivers(rows), {total:5,free:1,busy:1,reserved:1,offline:2,last_update:'2026-12-10 10:03:00'});
  assert.deepEqual(summarizeReceivers(rows.map(r => ({...r,state:'OFFLINE'}))),
    {total:5,free:0,busy:0,reserved:0,offline:5,last_update:'2026-12-10 10:03:00'});
  assert.deepEqual(summarizeReceivers([]),{total:0,free:0,busy:0,reserved:0,offline:0,last_update:null});
});
