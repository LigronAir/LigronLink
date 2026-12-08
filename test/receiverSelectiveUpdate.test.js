import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { replaceSrtDestinations } from "../src/database/srtDestinations.js";

test("una caja modificada no reescribe las otras ni elimina una reserva viva", async t => {
    const sql = new DatabaseSync(":memory:");
    t.after(() => sql.close());
    sql.exec(`CREATE TABLE equipos(uuid TEXT, usuario_id INTEGER, estado TEXT, ultima_conexion TEXT);
      CREATE TABLE srt_destinos(id INTEGER PRIMARY KEY, equipo_uuid TEXT, usuario_id INTEGER,
        source_id INTEGER, nombre TEXT, host TEXT, port INTEGER, mode TEXT, estado TEXT,
        reservado_por_uuid TEXT, ultima_actualizacion TEXT, fecha_creacion TEXT,
        UNIQUE(equipo_uuid, source_id));
      INSERT INTO equipos VALUES ('pi',1,'ONLINE',datetime('now'));`);
    const insert = sql.prepare("INSERT INTO srt_destinos (equipo_uuid,usuario_id,source_id,nombre,host,port,mode,estado,reservado_por_uuid) VALUES ('native',1,?1,?2,'host',?3,'listener',?4,?5)");
    const receivers = [];
    for (let id=1; id<=50; id++) {
        insert.run(id, `Caja ${id}`, 11000+id, id===2?'RESERVED':'FREE', id===2?'pi':null);
        receivers.push({sourceId:id,nombre:`Caja ${id}`,host:'host',port:11000+id,mode:'listener',estado:'FREE'});
    }
    receivers[3].estado = 'BUSY';
    const writes = [];
    const db = { prepare(query) { return { bind(...args) {
        const values = {};
        const stmt = sql.prepare(query.replace(/\?(\d+)/g, (_, n) => { values[`$a${n}`] = args[Number(n)-1]; return `$a${n}`; }));
        return { async all() { return {results: stmt.all(values)}; }, async run() {
            const result=stmt.run(values); writes.push(Number(result.changes)); return {meta:{changes:Number(result.changes)}};
        } };
    } }; } };
    await replaceSrtDestinations(db, {uuid:'native',usuarioId:1}, receivers);
    assert.deepEqual(writes, [0,1]);
    assert.deepEqual({...sql.prepare('SELECT estado,reservado_por_uuid FROM srt_destinos WHERE source_id=2').get()},
        {estado:'RESERVED',reservado_por_uuid:'pi'});
    assert.equal(sql.prepare('SELECT estado FROM srt_destinos WHERE source_id=4').get().estado,'BUSY');
    writes.length = 0;
    await replaceSrtDestinations(db, {uuid:'native',usuarioId:1},
        [{...receivers[4], estado:'BUSY'}], {partial:true});
    assert.deepEqual(writes, [1]);
    assert.equal(sql.prepare('SELECT estado FROM srt_destinos WHERE source_id=4').get().estado, 'BUSY');
    assert.equal(sql.prepare('SELECT estado FROM srt_destinos WHERE source_id=5').get().estado, 'BUSY');
    assert.equal(sql.prepare('SELECT estado FROM srt_destinos WHERE source_id=1').get().estado, 'FREE');
    // Un lote parcial vacío es un pulso: no altera ninguna vía.
    writes.length = 0;
    await replaceSrtDestinations(db, {uuid:'native',usuarioId:1}, [], {partial:true});
    assert.deepEqual(writes, []);
    assert.equal(sql.prepare('SELECT count(*) AS n FROM srt_destinos WHERE estado=\'FREE\'').get().n, 47);
    // Una fotografía completa puede retirar una vía que Native ya no publica.
    writes.length = 0;
    await replaceSrtDestinations(db, {uuid:'native',usuarioId:1}, receivers.slice(0,49));
    assert.equal(sql.prepare('SELECT estado FROM srt_destinos WHERE source_id=50').get().estado, 'OFFLINE');
    // Una Pi sin presencia no conserva una reserva obsoleta al actualizar.
    sql.exec("UPDATE equipos SET estado='OFFLINE' WHERE uuid='pi'");
    await replaceSrtDestinations(db, {uuid:'native',usuarioId:1}, [receivers[1]], {partial:true});
    assert.deepEqual({...sql.prepare('SELECT estado,reservado_por_uuid FROM srt_destinos WHERE source_id=2').get()},
        {estado:'FREE',reservado_por_uuid:null});
});
