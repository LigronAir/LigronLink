import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { syncPiAlias } from '../src/api/deviceStatus.js';
import { credentialHash } from '../src/security/deviceCredentials.js';
globalThis.crypto ||= webcrypto;
const token = 'a'.repeat(40);
const hash = await credentialHash(token);
function database() {
 const updates = [], reads = [];
 return {updates, reads, prepare(sql) {return {bind(...args) {return {
  async first() {reads.push(args); return sql.includes('FROM device_credentials') && args[0] === 'pi1' && args[1] === hash ? {device_uuid:'pi1'} : null;},
  async run() {updates.push(args); return {success:true};}
 };}};}};
}
const req = token => new Request('https://example.test', {headers:token ? {Authorization:'Device '+token} : {}});
test('la Pi autenticada publica un cambio sin escrituras repetidas', async () => {
 const db=database(), device={uuid:'pi1',tipo:'LigronPi',alias:'LigronPi'};
 assert.equal(await syncPiAlias(req(token),db,device,7,' Cámara 7 '),true);
 assert.deepEqual(db.updates,[['Cámara 7','pi1',7]]);
 assert.equal(device.alias,'Cámara 7');
 assert.equal(await syncPiAlias(req(token),db,device,7,'Cámara 7'),false);
 assert.equal(db.updates.length,1); assert.equal(db.reads.length,1);
});
test('sin credencial válida, con alias inválido o para otro equipo no modifica el alias', async () => {
 const db=database(), device={uuid:'pi1',tipo:'LigronPi',alias:'Original'};
 assert.equal(await syncPiAlias(req('b'.repeat(40)),db,device,7,'Intruso'),false);
 assert.equal(await syncPiAlias(req(),db,device,7,'Intruso'),false);
 assert.equal(await syncPiAlias(req(token),db,device,7,'x'.repeat(81)),false);
 assert.equal(await syncPiAlias(req(token),db,device,7,'mal\n nombre'),false);
 assert.equal(await syncPiAlias(req(token),db,{...device,uuid:'pi2'},7,'Otro'),false);
 assert.equal(device.alias,'Original'); assert.equal(db.updates.length,0);
});
