const express = require('express');
const {Pool} = require('pg');
const crypto = require('crypto');
const app = express();
const pool = new Pool({connectionString:process.env.DATABASE_URL});
const sessions = new Map();
app.use(express.json({limit:'2mb'}));
app.use('/api', (req,res,next)=>{res.set('Cache-Control','no-store'); next();});
const wrap = fn => (req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const auth = (req,res,next)=>{
  const token = (req.headers.authorization || '').replace(/^Bearer /,'');
  const expires = sessions.get(token);
  if (!expires || expires < Date.now()) return res.status(401).json({error:'Please log in again'});
  req.token=token; next();
};
function equal(a,b) {
  const hash=x=>crypto.createHash('sha256').update(String(x)).digest();
  return crypto.timingSafeEqual(hash(a),hash(b));
}
const attempts = new Map();
app.post('/api/login',(req,res)=>{
  const ip=req.ip, now=Date.now(), entry=attempts.get(ip)||{n:0,t:now};
  if(now-entry.t>600000){entry.n=0;entry.t=now;}
  if(++entry.n>20) return res.status(429).json({error:'Try again later'});
  attempts.set(ip,entry);
  if(!process.env.ADMIN_USER || !process.env.ADMIN_PASSWORD ||
     !equal(req.body.user,process.env.ADMIN_USER) || !equal(req.body.pass,process.env.ADMIN_PASSWORD))
    return res.status(401).json({error:'Invalid login'});
  const token=crypto.randomBytes(32).toString('hex');
  sessions.set(token,now+8*3600000); res.json({token});
});
app.post('/api/logout',auth,(req,res)=>{sessions.delete(req.token);res.json({ok:true});});
app.get('/api/rooms',auth,wrap(async(req,res)=>{
  const {rows}=await pool.query('SELECT id, data FROM rooms ORDER BY position, id');
  const replies=await pool.query('SELECT room_id, data FROM responses ORDER BY id DESC');
  res.json(rows.map(r=>({...r.data,responses:replies.rows.filter(x=>x.room_id===r.id).map(x=>x.data)})));
}));
app.put('/api/rooms',auth,wrap(async(req,res)=>{
  const rooms=req.body;
  if(!Array.isArray(rooms) || rooms.length>500 || rooms.some(r=>!r || typeof r.id!=='string' || !/^\d{6}$/.test(r.code) || !Array.isArray(r.questions) || !Array.isArray(r.liveMessages)) ||
     new Set(rooms.map(r=>r.id)).size!==rooms.length || new Set(rooms.map(r=>r.code)).size!==rooms.length)
    return res.status(400).json({error:'Invalid rooms'});
  const c=await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('DELETE FROM rooms WHERE NOT (id = ANY($1::text[]))',[rooms.map(r=>r.id)]);
    for(let i=0;i<rooms.length;i++){
      const {responses,...data}=rooms[i];
      await c.query('INSERT INTO rooms(id,code,data,position) VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET code=EXCLUDED.code,data=EXCLUDED.data,position=EXCLUDED.position',[data.id,data.code,JSON.stringify(data),i]);
    }
    await c.query('COMMIT');res.json({ok:true});
  } catch(e){await c.query('ROLLBACK');throw e;} finally{c.release();}
}));
app.get('/api/room/:code',wrap(async(req,res)=>{
  const {rows}=await pool.query('SELECT data FROM rooms WHERE code=$1',[req.params.code]);
  if(!rows.length) return res.status(404).json({error:'Room not found'});
  const r=rows[0].data;
  if(!r.enabled) return res.status(403).json({error:'Room is paused'});
  const {responses,...publicRoom}=r;res.json(publicRoom);
}));
app.post('/api/responses/:code',wrap(async(req,res)=>{
  const {rows}=await pool.query('SELECT id,data FROM rooms WHERE code=$1',[req.params.code]);
  if(!rows.length || !rows[0].data.enabled) return res.status(404).json({error:'Room unavailable'});
  const answers=req.body.answers, questions=rows[0].data.questions;
  if(!Array.isArray(answers) || answers.length!==questions.length || answers.some(a=>typeof a.answer!=='string' || a.answer.length>10000))
    return res.status(400).json({error:'Invalid answers'});
  const data={id:'resp-'+crypto.randomUUID(),timestamp:new Date().toISOString(),answers:answers.map((a,i)=>({question:questions[i].text,answer:a.answer}))};
  await pool.query('INSERT INTO responses(room_id,data) VALUES($1,$2)',[rows[0].id,JSON.stringify(data)]);
  res.json({ok:true});
}));
app.get('/',(req,res)=>res.sendFile(__dirname+'/index.html'));
app.use((err,req,res,next)=>{console.error(err.message);res.status(500).json({error:'Server error'});});
async function start(){
  if(!process.env.DATABASE_URL || !process.env.ADMIN_USER || !process.env.ADMIN_PASSWORD) throw Error('Set DATABASE_URL, ADMIN_USER and ADMIN_PASSWORD');
  await pool.query(`CREATE TABLE IF NOT EXISTS rooms(id text PRIMARY KEY,code text UNIQUE NOT NULL,data jsonb NOT NULL,position integer NOT NULL);
  CREATE TABLE IF NOT EXISTS responses(id bigserial PRIMARY KEY,room_id text REFERENCES rooms(id) ON DELETE CASCADE,data jsonb NOT NULL);`);
  app.listen(process.env.PORT || 10000,'0.0.0.0');
}
start().catch(e=>{console.error(e.message);process.exit(1);});
