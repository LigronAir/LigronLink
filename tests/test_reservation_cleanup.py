"""El filtro indexado conserva el contrato de caducidad y aislamiento."""
import re, sqlite3, pathlib
root=pathlib.Path(__file__).resolve().parents[1]
source=(root/'src/api/srtReceivers.js').read_text(encoding='utf-8')
sql=re.search(r"UPDATE srt_destinos\s+SET estado='FREE'.*?\n\s*\)\s*`\)", source, re.S).group(0).rsplit('`)',1)[0]
migration=(root/'migrations/0006_srt_cleanup_lookup.sql').read_text(encoding='utf-8-sig')
def build():
 db=sqlite3.connect(':memory:')
 db.executescript('''CREATE TABLE srt_destinos(equipo_uuid TEXT,usuario_id INT,source_id INT,estado TEXT,reservado_por_uuid TEXT,ultima_actualizacion TEXT);
 CREATE TABLE equipos(uuid TEXT,usuario_id INT,estado TEXT,ultima_conexion TEXT);
 CREATE INDEX idx_owner ON srt_destinos(usuario_id,equipo_uuid,reservado_por_uuid,source_id);
 INSERT INTO equipos VALUES('online',1,'ONLINE',datetime('now')),('stale',1,'ONLINE',datetime('now','-90 seconds'));
 INSERT INTO srt_destinos VALUES('n',1,100,'ARMING',NULL,datetime('now','-90 seconds')),
 ('n',1,101,'ARMING',NULL,datetime('now')),('n',1,102,'RESERVED','online',datetime('now')),
 ('n',1,103,'RESERVED','stale',datetime('now')),('n',1,104,'BUSY','stale',datetime('now')),
 ('n',2,105,'ARMING',NULL,datetime('now','-90 seconds'));
 ''')
 db.executemany("INSERT INTO srt_destinos VALUES('n',1,?,'FREE',NULL,datetime('now'))",[(x,) for x in range(50)])
 return db

def test_optimized_cleanup_preserves_expiry_and_tenant_isolation():
 before=build();after=build();after.executescript(migration)
 old=sql.replace("AND estado IN ('ARMING','RESERVED') AND (",'AND (')
 before.execute(old,('n',1)); after.execute(sql,('n',1))
 rows=lambda db: db.execute('SELECT source_id,estado,reservado_por_uuid FROM srt_destinos ORDER BY source_id').fetchall()
 assert rows(before)==rows(after)
 states=dict(after.execute('SELECT source_id,estado FROM srt_destinos WHERE source_id>=100'))
 assert states=={100:'FREE',101:'ARMING',102:'RESERVED',103:'FREE',104:'BUSY',105:'ARMING'}
 plan=' '.join(str(row) for row in after.execute('EXPLAIN QUERY PLAN '+sql,('n',1)))
 assert 'idx_srt_cleanup_pending' in plan
