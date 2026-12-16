// Isolated commercial tracking; existing HILEX records remain untouched.
const {randomUUID}=require('crypto');
module.exports=function(app,redis,auth,limit){
 const prefix='bizapp:commercial:v1:';
 const origins=new Set(['https://bizappzw.co.zw','https://www.bizappzw.co.zw']);
 const channels=['hilex','pi_factory','organic_search','social','external_referral','direct_unknown','whatsapp','email','telephone','offline','bizappu'];
 const stages=['new','contacted','quoted','accepted','development','delivered','closed'];
 const clean=(v,n=200)=>typeof v==='string'?v.trim().slice(0,n):'';
 const wrap=fn=>async(req,res)=>{res.set('Cache-Control','no-store');if(!redis)return res.status(503).json({error:'Storage unavailable'});try{await fn(req,res)}catch(e){console.error('Commercial storage error',e.message);res.status(500).json({error:'Commercial storage failed'})}};
 const origin=(req,res,next)=>origins.has(req.headers.origin)?next():res.status(403).json({error:'Origin not allowed'});
 const admin=(req,res,next)=>auth(req,res)&&next();
 const day=()=>new Date().toISOString().slice(0,10);
 const channel=v=>channels.includes(v)?v:'direct_unknown';
 app.post('/bizapp/commercial/event',origin,limit(120,60000),wrap(async(req,res)=>{
 const {event,page,source}=req.body||{};if(!['page_view','whatsapp_click','email_click','phone_click'].includes(event)||typeof page!=='string'||!/^\/[a-zA-Z0-9/_.-]{0,150}$/.test(page))return res.status(400).json({error:'Invalid event'});
 const key=prefix+'traffic:'+day();await redis.hincrby(key,event+':'+channel(source)+':'+page,1);await redis.expire(key,90*86400);res.status(202).json({ok:true});
 }));
 async function create(req,res,manual){const d=req.body||{};const name=clean(d.name,80),phone=clean(d.phone,40),details=clean(d.details,1000);if(!name||!phone||!details||(!manual&&d.consent!==true))return res.status(400).json({error:'Name, contact, requirements and consent required'});
 const id=typeof d.requestId==='string'&&/^[a-f0-9-]{36}$/.test(d.requestId)?d.requestId:randomUUID();const key=prefix+'lead:'+id;
 const lead={id,reference:'BZ-'+id.slice(0,8).toUpperCase(),createdAt:new Date().toISOString(),name,phone,details,domain:clean(d.domain,100),service:manual?clean(d.service,100):'Pi App Factory',package:clean(d.package,100),appStatus:clean(d.status,100),source:channel(d.source),stage:'new',note:'',quoteUSD:0};
 const saved=await redis.set(key,lead,{nx:true});await redis.zadd(prefix+'index',{score:Date.now(),member:id});res.status(saved?201:200).json({ok:true,reference:lead.reference});}
 app.post('/bizapp/commercial/lead',origin,limit(10,60000),wrap((q,s)=>create(q,s,false)));
 app.post('/admin/bizapp/commercial/lead',admin,wrap((q,s)=>create(q,s,true)));
 app.get('/admin/bizapp/commercial',admin,wrap(async(req,res)=>{const ids=await redis.zrange(prefix+'index',0,199,{rev:true});const leads=(await Promise.all(ids.map(id=>redis.get(prefix+'lead:'+id)))).filter(Boolean);const dates=Array.from({length:30},(_,i)=>new Date(Date.now()-i*86400000).toISOString().slice(0,10));const traffic={};for(const row of await Promise.all(dates.map(d=>redis.hgetall(prefix+'traffic:'+d))))for(const [k,v] of Object.entries(row||{}))traffic[k]=(traffic[k]||0)+Number(v);res.json({leads,traffic,total:await redis.zcard(prefix+'index')});}));
 app.post('/admin/bizapp/commercial/update',admin,wrap(async(req,res)=>{const d=req.body||{};if(!/^[a-f0-9-]{36}$/.test(d.id||'')||!stages.includes(d.stage)||!Number.isFinite(d.quoteUSD)||d.quoteUSD<0)return res.status(400).json({error:'Invalid update'});const key=prefix+'lead:'+d.id;const l=await redis.get(key);if(!l)return res.status(404).json({error:'Lead not found'});await redis.set(key,{...l,stage:d.stage,note:clean(d.note,1000),quoteUSD:d.quoteUSD,updatedAt:new Date().toISOString()});res.json({ok:true});}));
};
