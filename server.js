import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { db, seed, MONGO, PERSISTENT, freshDb, syncDb } from './src/db.js';
import { storeMiddleware, storeHealth, photo, trackEvent, funnelRows, storeVersion, warmStore } from './src/store.js';
import { geminiKey, speak as speakText, transcribe, voiceModels } from './src/voice.js';
import { login, signToken, publicUser, attachUser, requireAuth, requireRole, adminSetup } from './src/auth.js';
import { ask } from './src/assistant.js';
import { liveSession } from './src/live.js';
import { demandBoard, productReport } from './src/forecast.js';
import { KERALA_DISTRICTS, localBodies, localBody, matchLocalBody } from './src/geo.js';
import bcrypt from 'bcryptjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.use(express.json({ limit: '6mb' }));
if (MONGO) {
  app.get('/api/health', async (_req, res) => { const h = await storeHealth(); res.set('Cache-Control', 'no-store').status(h.ok ? 200 : 503).json(h); });
  // photos are stored once each under a fingerprint of their content, so they can be cached forever
  app.get('/api/photo/:id', async (req, res) => {
    try {
      const p = await photo(req.params.id);
      if (!p) return res.status(404).end();
      res.set({ 'Content-Type': p.mime, 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' }).end(p.data);
    } catch (e) { res.status(503).end(); }
  });
  app.use('/api', storeMiddleware);
}
// keep this instance's database replica current, and push writes back before replying
app.use('/api', (req, res, next) => {
  try { freshDb(); } catch (e) {}
  if (req.method !== 'GET' && PERSISTENT) res.on('finish', () => { try { syncDb(); } catch (e) {} });
  next();
});
// health: tells the team whether data is actually being saved
app.get('/api/health', (_req, res) => res.json({ ok: true, persistent: PERSISTENT,
  storage: PERSISTENT ? 'turso' : (process.env.VERCEL ? 'temporary (/tmp on each serverless instance — data is lost)' : 'local file'),
  host: process.env.VERCEL ? 'vercel' : (process.env.RENDER ? 'render' : 'local'),
  businesses: db.prepare('SELECT COUNT(*) c FROM businesses').get().c,
  self_registered: db.prepare("SELECT COUNT(*) c FROM businesses WHERE source='self'").get().c,
  ...(_req.query.diag ? (()=>{ const q=(sql)=>{ try{ return db.prepare(sql).all(); }catch(e){ return 'ERR '+e.message; } };
    return { by_status:q("SELECT status, COUNT(*) c FROM businesses GROUP BY status"),
      joined:q("SELECT COUNT(*) c FROM businesses b JOIN categories c ON c.id=b.category_id"),
      categories:q("SELECT id, slug FROM categories ORDER BY id"), biz_cats:q("SELECT category_id, COUNT(*) c FROM businesses GROUP BY category_id"),
      featured:q("SELECT featured, COUNT(*) c FROM businesses GROUP BY featured"), cols:q("SELECT name, dflt_value FROM pragma_table_info('businesses') WHERE name IN ('status','source','featured')") }; })() : {}) }));
app.use(attachUser);

// Ensure DB has data (self-seeds on first boot / after an ephemeral reset).
// On Vercel several instances can boot at once against the same empty Turso DB; only one
// seed wins — the others must not crash, they just pull the winner's data.
try { seed(); }
catch (e) { console.warn('⚠️  Seed skipped (another instance is seeding):', e.message); try { syncDb(); } catch (e2) {} }

/* ---------------- helpers ---------------- */
const IST_OFFSET = 5.5 * 60; // minutes
function nowISTminutes() {
  const utc = new Date();
  const m = utc.getUTCHours() * 60 + utc.getUTCMinutes() + IST_OFFSET;
  return ((m % 1440) + 1440) % 1440;
}
function todayIST() { return new Date(Date.now() + IST_OFFSET * 60000).toISOString().slice(0, 10); }
/* Special-day / holiday timings: [{date:'YYYY-MM-DD', label, closed, open:'HH:MM', close:'HH:MM'}] */
const hm = (v) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '')); return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? Number(m[1]) * 60 + Number(m[2]) : null; };
function cleanSpecialHours(v) {
  let a = v; if (typeof a === 'string') { try { a = JSON.parse(a); } catch (e) { a = []; } }
  if (!Array.isArray(a)) return [];
  const seen = new Set(), out = [];
  for (const x of a) {
    const date = String((x && x.date) || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || seen.has(date)) continue;
    const closed = !!(x.closed === true || x.closed === 'yes' || x.closed === 1);
    const o = hm(x.open), c = hm(x.close); if (!closed && (o == null || c == null)) continue;
    seen.add(date); out.push({ date, label: String(x.label || '').trim().slice(0, 60), closed, open: closed ? null : x.open, close: closed ? null : x.close });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date)).slice(0, 60);
}
function withOpen(b) {
  if (b == null) return b;
  const n = nowISTminutes();
  const fmt = (mins) => { let h = Math.floor(mins / 60), mm = mins % 60; const ap = h >= 12 ? 'PM' : 'AM'; h = h % 12 || 12; return `${h}:${String(mm).padStart(2,'0')} ${ap}`; };
  let om = b.open_min, cm = b.close_min, special = null;
  if (b.special_hours) { special = cleanSpecialHours(b.special_hours).find(x => x.date === todayIST()) || null; }
  if (special && special.closed) return { ...b, is_open: false, special_today: special, hours_label: `Closed today${special.label ? ' · ' + special.label : ''}` };
  if (special) { om = hm(special.open); cm = hm(special.close); }
  const open = om <= cm ? (n >= om && n < cm) : (n >= om || n < cm);
  const tag = special && special.label ? ` · ${special.label}` : (special ? ' · special hours' : '');
  return { ...b, is_open: open, special_today: special, hours_label: ((om===0 && cm>=1439) ? 'Open 24 hours' : (open ? `Open until ${fmt(cm)}` : `Opens ${fmt(om)}`)) + tag };
}
const catName = db.prepare('SELECT id,name,slug,name_ml,icon,color1,color2,kind FROM categories');

/* ---------------- auth ---------------- */
app.post('/api/auth/login', (req, res) => {
  const { identifier, password } = req.body || {};
  const user = login(identifier, password);
  if (!user) return res.status(401).json({ error: 'Invalid email/phone or password.' });
  res.json({ token: signToken(user), user: publicUser(user) });
});
app.post('/api/auth/admin-setup', (req, res) => {
  const r = adminSetup((req.body || {}).code, (req.body || {}).password);
  res.status(r.status).json(r.error ? { error: r.error } : { ok: true, email: r.email });
});
app.post('/api/auth/register', (req, res) => {
  let { name, email, phone, password } = req.body || {};
  name = (name||'').trim(); email = (email||'').trim().toLowerCase(); phone = (phone||'').trim();
  if (!name || !email || !phone || !password) return res.status(400).json({ error: 'Please fill in all fields.' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  const exists = db.prepare('SELECT id FROM users WHERE email=? OR phone=?').get(email, phone);
  if (exists) return res.status(409).json({ error: 'An account already exists with this email or phone.' });
  const hash = bcrypt.hashSync(password, 10);
  const colors = ['#0D9488','#F97362','#6366F1','#0EA5E9','#EC4899','#F59E0B'];
  const info = db.prepare("INSERT INTO users(name,email,phone,password_hash,role,avatar_color) VALUES (?,?,?,?,'customer',?)")
    .run(name, email, phone, hash, colors[Math.floor(Math.random()*colors.length)]);
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
  res.json({ token: signToken(user), user: publicUser(user) });
});
/* ---------------- partner self-registration ---------------- */
// Public: a shop owner registers from the Partner app. Creates a business_partner
// login + their business as 'pending'. Nothing goes public until an admin approves.
// Flow (Dec 2026 review): 3 steps — 1 Shop details (incl. contact, location, optional
// timings + photos) · 2 Documents (optional) · 3 Review & submit (plan).
const SERVICE_CATEGORIES=[
  ['Home Services','🏠',['Electrician','Plumber','Carpenter','Painter']],
  ['Repair & Maintenance','🔧',['AC Repair','Fridge Repair','Mobile Repair']],
  ['Beauty & Personal Care','💇',['Beautician','Makeup Artist','Barber']],
  ['Health Services','🩺',['Nurse','Physiotherapist','Home Care']],
  ['Education','📚',['Tutor','Home Tuition','Music Teacher']],
  ['Vehicle Services','🚗',['Mechanic','Car Wash','Towing']],
  ['Professional Services','💼',['Accountant','Lawyer','Consultant']],
  ['Events & Functions','🎉',['Photographer','Caterer','Decorator']],
  ['Cleaning Services','🧹',['Home Cleaning','Water Tank Cleaning']],
  ['Construction','🏗️',['Mason','Contractor','Interior Designer']],
  ['Transportation','🚚',['Taxi','Pickup','Goods Transport']],
  ['Digital Services','💻',['Graphic Designer','Web Developer','Digital Marketing']],
  ['Agriculture','🌱',['Gardener','Farm Worker','Agricultural Consultant']],
  ['Personal & Other Services','🧵',['Tailor','Laundry','Pet Groomer','Other']],
].map(([name,icon,subs])=>({name,icon,subs}));
// Shop (goods) categories — 16 groups shown in the Partner registration (Dec 2026 list).
// Each is also a customer-app category (slug); `home` is the broader browse category it rolls up into.
import { SHOP_SLUGS } from './src/db.js';
// `home` is the customer-app browse category the shop is listed under.
const SHOP_CATEGORIES=[
  ['Grocery & Supermarket','🛒','food-grocery',['Supermarket','Grocery Shop','Provision Store','Bakery','Fruits & Vegetables','Wholesale Grocery']],
  ['Fashion & Clothing','👗','shopping',["Men's Wear","Women's Wear",'Kids Wear','Boutique','Textile Shop','Uniform Shop','Readymade Garments']],
  ['Jewellery & Accessories','💍','shopping',['Gold Jewellery','Diamond Jewellery','Silver Jewellery','Artificial Jewellery','Watches','Bags','Accessories']],
  ['Electronics & Mobiles','📱','shopping',['Mobile Phones','Electronics','Computers','Laptops','Mobile Accessories','Home Appliances']],
  ['Home & Furniture','🛋️','shopping',['Furniture','Home Decor','Kitchenware','Home Appliances','Lighting','Hardware','Household Items']],
  ['Medical & Healthcare Products','💊','healthcare',['Medical Store','Pharmacy','Surgical Equipment','Medical Supplies','Health Products']],
  ['Footwear & Leather','👞','shopping',["Men's Footwear","Women's Footwear",'Kids Footwear','Bags','Leather Products']],
  ['Cosmetics & Beauty Products','💄','shopping',['Cosmetics','Skincare','Haircare','Perfumes','Beauty Products']],
  ['Building Materials & Hardware','🧱','shopping',['Cement','Steel','Paint Shop','Electrical Shop','Plumbing Materials','Tiles','Sanitaryware']],
  ['Automobile & Spare Parts','🛞','shopping',['Car Accessories','Bike Accessories','Spare Parts','Tyres','Batteries','Lubricants']],
  ['Books, Stationery & Gifts','📚','shopping',['Book Shop','Stationery','School Supplies','Gift Shop','Toys','Art Supplies']],
  ['Food & Bakery Products','🧁','food-grocery',['Bakery','Cake Shop','Sweets','Snacks','Meat Shop','Fish Shop','Dairy Products']],
  ['Agriculture & Garden Products','🌱','shopping',['Seeds','Fertilizers','Pesticides','Plant Nursery','Gardening Tools','Agricultural Equipment']],
  ['Pet Supplies','🐾','shopping',['Pet Food','Pet Accessories','Pet Products','Aquarium Supplies']],
  ['Gifts & Speciality Stores','🎁','shopping',['Handicrafts','Souvenirs','Fancy Store','Party Supplies','Religious Items']],
  ['Wholesale & Distribution','📦','shopping',['Wholesale Dealers','Distributors','Traders','Suppliers','Bulk Products']],
].map(([name,icon,home,subs])=>({name,icon,home,subs,slug:SHOP_SLUGS[name]}));
// Browse category → the shop categories listed inside it (Shopping shows Fashion, Electronics…)
const CHILD_CATS = SHOP_CATEGORIES.reduce((m,c)=>{ (m[c.home]=m[c.home]||[]).push(c.slug); return m; },{});
const catSlugs = (slug) => [slug, ...(CHILD_CATS[slug]||[])];
const WEEKDAYS=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
const TRIAL_PLAN_ID=4, TRIAL_LIMIT=1000;
const trialUsed=()=>db.prepare("SELECT COUNT(*) c FROM businesses WHERE source='self' AND plan_id=?").get(TRIAL_PLAN_ID).c;
// Panchayat-level mapping (phase 1). Each local body (grama panchayat / municipality / corporation)
// gets one Local Link area so a shop is listed under the place it actually registered in.
// Existing seeded areas are reused when the local body is already known (e.g. Kunnamangalam).
const _nm=(x)=>String(x||'').toLowerCase().replace(/[^a-z]/g,'');
function areaForLocalBody(lb, geo){
  const dRow = db.prepare('SELECT id FROM districts WHERE lower(name)=lower(?)').get(lb.district)
    || { id: Number(db.prepare('INSERT INTO districts(name,state) VALUES (?,?)').run(lb.district,'Kerala').lastInsertRowid) };
  const type = lb.type==='Panchayat' ? 'Panchayath' : lb.type;
  const known = db.prepare('SELECT id,name FROM panchayaths WHERE district_id=?').all(dRow.id)
    .find(p=>_nm(p.name)===_nm(lb.name) || (_nm(lb.name).length>4 && _nm(p.name).startsWith(_nm(lb.name))));
  const pId = known ? known.id : Number(db.prepare('INSERT INTO panchayaths(district_id,name,type) VALUES (?,?,?)').run(dRow.id, lb.name, type).lastInsertRowid);
  const areas = db.prepare('SELECT id,name,lat,lng FROM areas WHERE panchayath_id=? ORDER BY id').all(pId);
  const main = areas.find(a=>_nm(a.name)===_nm(lb.name)) || areas[0];
  if (main) { if (main.lat==null && geo) db.prepare('UPDATE areas SET lat=?, lng=? WHERE id=?').run(geo.lat, geo.lng, main.id); return main.id; }
  return Number(db.prepare('INSERT INTO areas(panchayath_id,name,lat,lng) VALUES (?,?,?,?)').run(pId, lb.name, geo?geo.lat:null, geo?geo.lng:null).lastInsertRowid);
}
app.get('/api/partner/register/options', (_req, res) => {
  const used=trialUsed();
  res.json({
    shop_categories: SHOP_CATEGORIES.map(({name,icon,subs})=>({name,icon,subs})), service_categories: SERVICE_CATEGORIES, districts: KERALA_DISTRICTS, weekdays: WEEKDAYS,
    plans: db.prepare('SELECT id,name,price,period,tagline FROM subscription_plans ORDER BY sort').all(),
    trial: { plan_id: TRIAL_PLAN_ID, limit: TRIAL_LIMIT, used, available: used < TRIAL_LIMIT },
  });
});
// Kerala LSG drop-downs: district → local bodies → wards (localities)
app.get('/api/geo/local-bodies', (req, res) => {
  const d=String(req.query.district||''); if(!KERALA_DISTRICTS.includes(d)) return res.status(400).json({ error:'Unknown district' });
  res.set('Cache-Control','public, max-age=86400'); res.json(localBodies(d));
});
app.get('/api/geo/localities', (req, res) => {
  const b=localBody(req.query.local_body_id); if(!b) return res.status(404).json({ error:'Unknown local body' });
  res.set('Cache-Control','public, max-age=86400'); res.json({ id:b.id, name:b.name, type:b.type, district:b.district, localities:b.wards });
});
// Fill the address from a map pin: Google Geocoding when a key is set, otherwise OpenStreetMap Nominatim.
app.get('/api/geo/reverse', async (req, res) => {
  const lat=Number(req.query.lat), lng=Number(req.query.lng);
  if(!(lat>=8 && lat<=13.2 && lng>=74.5 && lng<=77.6)) return res.status(400).json({ error:'That location is outside Kerala.' });
  const out={ lat, lng, address:'', pincode:'', district:'', local_body_id:null, names:[] };
  try{
    const key=googleKey();
    if(key){
      const r=await fetch(`https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${key}`); const j=await r.json();
      const g=(j.results||[])[0];
      if(g){ out.address=g.formatted_address||''; for(const c of g.address_components||[]){ if(c.types.includes('postal_code')) out.pincode=c.long_name;
        if(c.types.includes('administrative_area_level_3')||c.types.includes('locality')||c.types.includes('sublocality')) out.names.push(c.long_name);
        if(c.types.includes('administrative_area_level_2')) out.district=c.long_name; } }
    }
    if(!out.address){
      const r=await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&addressdetails=1&accept-language=en`,{ headers:{ 'User-Agent':'LocalLink/1.0 (partner registration)' } });
      const j=await r.json(); const a=j.address||{};
      out.address=j.display_name||''; out.pincode=a.postcode||''; out.district=a.state_district||a.county||'';
      out.names=[a.village,a.town,a.city,a.suburb,a.municipality,a.city_district,a.hamlet,a.neighbourhood].filter(Boolean);
    }
  }catch(e){ return res.status(502).json({ error:'Could not look up that location. Please type your address.' }); }
  out.district=KERALA_DISTRICTS.find(d=>out.district.toLowerCase().replace(/[^a-z]/g,'').includes(d.toLowerCase().slice(0,6)))||'';
  if(out.district) out.local_body_id=matchLocalBody(out.district,...out.names);
  out.pincode=String(out.pincode).replace(/\D/g,'').slice(0,6);
  // Map services often have no postcode for rural Kerala: look the place up in India Post's directory
  if(!/^\d{6}$/.test(out.pincode) && out.district){ const lb=out.local_body_id && localBody(out.local_body_id);
    out.pincode=await postPincode([...out.names, lb&&lb.name].filter(Boolean), out.district) || ''; }
  res.json(out);
});
// India Post directory: PIN code of a post office by place name, kept to the right district.
const pinCache=new Map();
async function postPincode(names, district){
  for(const raw of [...new Set(names.map(n=>String(n||'').replace(/\b(grama panchayat|panchayat|panchayath|municipality|corporation)\b/ig,'').trim()).filter(n=>n.length>2))].slice(0,4)){
    const k=raw.toLowerCase()+'|'+district; if(pinCache.has(k)){ if(pinCache.get(k)) return pinCache.get(k); continue; }
    let pin='';
    // 1) India Post directory (its HTTPS certificate is sometimes broken, so plain HTTP is tried as well)
    for(const base of ['https://api.postalpincode.in','http://api.postalpincode.in']){
      try{ const r=await fetch(base+'/postoffice/'+encodeURIComponent(raw),{signal:AbortSignal.timeout(5000)}); const j=await r.json();
        const offices=((j&&j[0]&&j[0].PostOffice)||[]).filter(o=>/kerala/i.test(o.State||'') && String(o.District||'').toLowerCase().slice(0,5)===district.toLowerCase().slice(0,5));
        const best=offices.find(o=>String(o.Name||'').toLowerCase()===raw.toLowerCase()) || offices.find(o=>/head post office|sub post office/i.test(o.BranchType||'')) || offices[0];
        pin=best?String(best.Pincode||''):''; if(/^\d{6}$/.test(pin)) break; }catch(e){}
    }
    // 2) OpenStreetMap place search as a fallback
    if(!/^\d{6}$/.test(pin)){
      try{ const r=await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=5&countrycodes=in&q=${encodeURIComponent(raw+', '+district+', Kerala')}`,{ headers:{ 'User-Agent':'LocalLink/1.0 (partner registration)' }, signal:AbortSignal.timeout(6000) });
        const j=await r.json(); const hit=(Array.isArray(j)?j:[]).map(x=>String((x.address||{}).postcode||'').replace(/\D/g,'')).find(x=>/^6[7-9]\d{4}$/.test(x)); pin=hit||''; }catch(e){}
    }
    pinCache.set(k,pin); if(/^\d{6}$/.test(pin)) return pin;
  }
  return '';
}
// PIN code for a district + local body (used when the person picks their panchayat without GPS)
app.get('/api/geo/pincode', async (req,res)=>{
  const district=KERALA_DISTRICTS.find(d=>d===req.query.district); const lb=localBody(req.query.local_body_id);
  if(!district) return res.status(400).json({ error:'Unknown district' });
  let pincode='';
  try{ pincode=await postPincode([req.query.locality, lb&&lb.name].filter(Boolean), district); }catch(e){}
  res.json({ pincode, found: /^\d{6}$/.test(pincode) });
});
app.post('/api/partner/register', (req, res) => {
  const b = req.body || {}; const s = (v, n=200) => String(v ?? '').trim().slice(0, n);
  const ptype = b.partner_type==='service' ? 'service' : 'goods';
  const OTHER='Other';
  // Indian mobile: 10 digits (a +91 / 91 / 0 prefix is stripped); stored as +91XXXXXXXXXX
  const mobile = (v) => { const d=String(v||'').replace(/\D/g,'').replace(/^(91|0)(?=\d{10}$)/,''); return /^\d{10}$/.test(d) ? '+91'+d : null; };
  const img = (v) => { v=String(v||''); return /^data:image\/(jpeg|png|webp);base64,/.test(v) && v.length < 1500000 ? v : null; };
  const toMin=(v,d)=>{ const m=/^(\d{1,2}):(\d{2})$/.exec(String(v||'')); return m ? Math.min(1439, Number(m[1])*60+Number(m[2])) : d; };
  const yes=(v)=>v===true||v==='yes';
  const E=(error,step,field)=>res.status(400).json({ error, step, field });
  const nameOk=(v)=>/^[\p{L}][\p{L}\p{M} .'-]{1,79}$/u.test(v);
  // Sub-category is optional and several can be chosen; stored as "A, B, C" (plus the list in reg_details)
  const pickSubs=(valid, chosen, otherText, det)=>{ const list=(Array.isArray(chosen)?chosen:(chosen?[chosen]:[])).map(x=>String(x||'').trim());
    const out=[...new Set(list.filter(x=>x!==OTHER&&valid.includes(x)))]; const ot=s(otherText,60);
    if(list.includes(OTHER)&&ot){ out.push(ot); det.subcategory_other=ot; }
    if(out.length) det.subcategories=out.slice(0,10); return out.slice(0,10).join(', ').slice(0,200); };
  // --- step 1: shop / provider details ---
  const biz=s(b.business_name,100), name=s(b.name,80), description=s(b.description,500);
  let cat, catLabel, subcategory, details={};
  if (ptype==='goods') {
    if (!biz) return E('Please enter your shop name.',1,'business_name');
    let home='shopping';
    if (b.shop_category===OTHER) { catLabel=s(b.category_other,60); if(!catLabel) return E('Please type your shop category.',1,'category_other');
      details.category_other=catLabel; subcategory=s(b.subcategory_other,60)||catLabel; }
    else { const sc=SHOP_CATEGORIES.find(c=>c.name===b.shop_category); if(!sc) return E('Please choose a shop category.',1,'shop_category');
      catLabel=sc.name; home=sc.home;
      subcategory=pickSubs(sc.subs, b.shop_subcategory, b.subcategory_other, details) || catLabel; }
    const own=SHOP_CATEGORIES.find(c=>c.name===catLabel);
    cat=(own && db.prepare('SELECT id,name,icon,color1,color2 FROM categories WHERE slug=?').get(own.slug))
      || db.prepare('SELECT id,name,icon,color1,color2 FROM categories WHERE slug=?').get(home) || db.prepare("SELECT id,name,icon,color1,color2 FROM categories WHERE kind='business' ORDER BY sort").get();
    details.shop_category=catLabel;
  } else {
    if (b.service_category===OTHER) { catLabel=s(b.category_other,60); if(!catLabel) return E('Please type your service category.',1,'category_other'); details.category_other=catLabel;
      subcategory=s(b.subcategory_other,60)||catLabel; }
    else { const sc=SERVICE_CATEGORIES.find(c=>c.name===b.service_category); if(!sc) return E('Please choose a service category.',1,'service_category'); catLabel=sc.name;
      subcategory=pickSubs(sc.subs, b.service_subcategory, b.subcategory_other, details) || catLabel; }
    cat = db.prepare("SELECT id,name,icon,color1,color2 FROM categories WHERE slug='services'").get() || db.prepare("SELECT id,name,icon,color1,color2 FROM categories WHERE kind='business' ORDER BY sort").get();
    details.service_category=catLabel;
  }
  if (!name) return E(ptype==='goods'?'Please enter the shop owner name.':'Please enter your name.',1,'name');
  if (!nameOk(name)) return E('Name can only contain letters and spaces.',1,'name');
  const ownerPhone=mobile(b.phone), shopPhone=mobile(b.same_number?b.phone:(b.shop_phone||b.phone)), whatsapp=mobile(b.same_number?b.phone:b.whatsapp);
  if (!shopPhone) return E('Please enter 10 digit number',1,'shop_phone');
  if (!ownerPhone) return E('Please enter 10 digit number',1,'phone');
  if (!whatsapp) return E('Please enter 10 digit number',1,'whatsapp');
  const email=s(b.email,120).toLowerCase(); if (email && !/^\S+@\S+\.\S+$/.test(email)) return E('Please enter a valid email address.',1,'email');
  // Partners sign in with their mobile number and a 4-digit PIN (entered twice in the form)
  const pin=String(b.pin??'').trim(); if (!/^\d{4}$/.test(pin)) return E('Please set a 4-digit PIN.',1,'pin');
  if (String(b.pin_confirm??'').trim()!==pin) return E('The two PINs do not match.',1,'pin_confirm');
  // location — every field comes from a fixed list
  const district=s(b.district,40); if (!KERALA_DISTRICTS.includes(district)) return E('Please choose your district.',1,'district');
  const lb=localBody(b.local_body_id); if (!lb || lb.district!==district) return E('Please choose your panchayat / municipality / corporation.',1,'local_body_id');
  // Phase 1: shops are mapped to their panchayat / municipality / corporation. Locality is optional
  // (kept for the address and for later locality-level mapping once there is enough data).
  let locality='';
  if (b.locality===OTHER) { locality=s(b.locality_other,120); if (locality) details.locality_other=true; }
  else if (b.locality) { locality=lb.wards.includes(b.locality)?b.locality:''; }
  const geo={ lat:Number(b.lat), lng:Number(b.lng) };
  const area_id=areaForLocalBody(lb, Number.isFinite(geo.lat)&&Number.isFinite(geo.lng)&&geo.lat?geo:null);
  const maps=s(b.maps_url,500), pincode=s(b.pincode,6); if (pincode && !/^\d{6}$/.test(pincode)) return E('Pincode must be 6 digits.',1,'pincode');
  // optional: timings & photos
  let days=WEEKDAYS.slice(0,6);
  if (ptype==='service') { const d=(Array.isArray(b.available_days)?b.available_days:[]).filter(x=>WEEKDAYS.includes(x)); if (d.length) days=d; }
  const cover=img(b.front_photo), inside=img(b.inside_photo), logo=img(b.logo);
  // --- step 2: documents (optional) ---
  const gstin=s(b.gstin,15).toUpperCase(); if (gstin && !/^[0-9A-Z]{15}$/.test(gstin)) return E('GSTIN should be 15 letters/numbers.',2,'gstin');
  // --- step 3: plan + terms ---
  let plan_id = db.prepare('SELECT id FROM subscription_plans WHERE id=?').get(Number(b.plan_id)) ? Number(b.plan_id) : TRIAL_PLAN_ID;
  if (plan_id===TRIAL_PLAN_ID && trialUsed()>=TRIAL_LIMIT) return E('The free trial was for the first 1,000 registrations and is now full. Please choose a plan.',3,'plan_id');
  if (!b.agree) return E('Please accept the partner terms to continue.',3,'agree');
  const pd=ownerPhone.slice(3);
  if (db.prepare('SELECT id FROM users WHERE phone IN (?,?,?)'+(email?' OR email=?':'')).get(...[ownerPhone,pd,'91'+pd].concat(email?[email]:[])))
    return res.status(409).json({ error:'An account already exists with this mobile number or email. Please sign in instead.', step:1, field:'phone' });
  Object.assign(details, { district, local_body_id: lb.id, local_body_type: lb.type, local_body: lb.name, locality, maps_url: maps||null,
    shop_phone: shopPhone, owner_phone: ownerPhone, weekly_holiday: s(b.weekly_holiday,20)||'None', inside_photo: inside,
    year_established: Number(b.year_established)||null, reg_seconds: Number(b.reg_seconds)>0 ? Math.min(3600, Math.round(Number(b.reg_seconds))) : null });
  if (ptype==='service') Object.assign(details, { experience_years: b.experience_years===''||b.experience_years==null?null:Number(b.experience_years)||0,
    home_service: yes(b.home_service), onsite_service: yes(b.onsite_service), emergency_service: yes(b.emergency_service),
    appointment_required: yes(b.appointment_required), available_days: days });
  const address=s(b.address,300);
  const methods = (Array.isArray(b.payment_methods)?b.payment_methods:['cash']).filter(m=>['cash','card','upi'].includes(m));
  const mode = ptype==='service' ? 'pickup' : (['pickup','delivery','pickup_delivery'].includes(b.delivery_mode) ? b.delivery_mode : 'pickup_delivery');
  const icon = ptype==='service' ? ((SERVICE_CATEGORIES.find(c=>c.name===details.service_category)||{}).icon||'🛠️') : cat.icon;
  let uid, bid;
  const tx = db.transaction(() => {
    const u = db.prepare("INSERT INTO users(name,email,phone,password_hash,role,avatar_color,area_id) VALUES (?,?,?,?,'business_partner','#0B5A55',?)")
      .run(name, email||null, ownerPhone, bcrypt.hashSync(pin, 10), area_id);
    uid = Number(u.lastInsertRowid);
    const bizName = biz || name;
    const slug = bizName.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'').slice(0,50)+'-'+Math.random().toString(36).slice(2,6);
    const r = db.prepare(`INSERT INTO businesses(owner_id,name,slug,category_id,subcategory,area_id,description,phone,whatsapp,address,
        rating,review_count,price_level,emoji,color1,color2,open_min,close_min,verification_status,status,plan_id,featured,payment_methods,upi_id,
        contact_name,contact_email,pincode,landmark,gstin,fssai,trade_license,delivery_mode,delivery_radius_km,association,source,
        partner_type,reg_details,cover_url,logo_url,special_hours)
      VALUES (?,?,?,?,?,?,?,?,?,?,0,0,2,?,?,?,?,?,'pending','pending',?,0,?,?,?,?,?,?,?,?,?,?,?,?,'self',?,?,?,?,?)`)
      .run(uid, bizName, slug, cat.id, subcategory, area_id, description||null,
        shopPhone, whatsapp, address||[locality, lb.name, district].filter(Boolean).join(', '),
        icon, cat.color1, cat.color2, toMin(b.open_time,540), toMin(b.close_time,1290), plan_id,
        (methods.length?methods:['cash']).join(','), methods.includes('upi') ? (s(b.upi_id,60)||null) : null,
        name, email||null, pincode||null, s(b.landmark,120)||null, gstin||null, s(b.fssai,20)||null, s(b.trade_license,40)||null,
        mode, mode==='pickup' ? null : (Number(b.delivery_radius_km)||3), s(b.association,120)||null,
        ptype, JSON.stringify(details), cover || (ptype==='service' ? logo : null), logo, JSON.stringify(cleanSpecialHours(b.special_hours)));
    bid = Number(r.lastInsertRowid);
    db.prepare("INSERT INTO notifications(user_id,type,title,body) VALUES (?,?,?,?)").run(uid,'announcement','Under review',
      `Thanks for registering ${bizName}. Your application is under review — usually 24–48 hours. You can look around the app meanwhile; adding products unlocks once you're approved.`);
    for (const a of db.prepare("SELECT id FROM users WHERE role IN ('admin','super_admin')").all())
      db.prepare("INSERT INTO notifications(user_id,type,title,body) VALUES (?,?,?,?)").run(a.id,'partner_application','New partner registration',`${bizName} (${ptype==='service'?'Service':'Shop'} · ${catLabel} · ${subcategory}) — ${[locality, lb.name].filter(Boolean).join(', ')}. Waiting for approval.`);
  });
  try { tx(); } catch (e) { return res.status(500).json({ error:'Could not register right now. Please try again.' }); }
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(uid);
  res.json({ token: signToken(user), user: publicUser(user), business_id: bid });
});
app.get('/api/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

/* ---------------- reference / bootstrap ---------------- */
app.get('/api/bootstrap', (req, res) => {
  const categories = db.prepare('SELECT * FROM categories WHERE active=1 ORDER BY sort').all();
  const districts = db.prepare('SELECT * FROM districts').all();
  const panchayaths = db.prepare('SELECT * FROM panchayaths').all();
  const areas = db.prepare('SELECT * FROM areas').all();
  const plans = db.prepare('SELECT * FROM subscription_plans ORDER BY sort').all().map(p => ({ ...p, features: JSON.parse(p.features) }));
  res.json({ categories, districts, panchayaths, areas, plans });
});

app.get('/api/categories', (_req, res) => res.json(db.prepare('SELECT * FROM categories WHERE active=1 ORDER BY sort').all()));

/* ---------------- businesses ---------------- */
app.get('/api/businesses', (req, res) => {
  const { category, area, q, sort, featured } = req.query;
  let sql = `SELECT b.*, c.name AS category_name, c.slug AS category_slug, c.icon AS category_icon, a.name AS area_name
             FROM businesses b JOIN categories c ON c.id=b.category_id LEFT JOIN areas a ON a.id=b.area_id
             WHERE b.status='approved'`;
  const args = [];
  if (category) { const cs=catSlugs(category); sql += ` AND c.slug IN (${cs.map(()=>'?').join(',')})`; args.push(...cs); }
  if (area) { sql += ' AND b.area_id=?'; args.push(area); }
  // newly approved self-registered shops are shown on the home rails for 30 days (they are never 'featured' otherwise)
  if (featured) { sql += " AND (b.featured=1 OR (b.source='self' AND COALESCE(b.reviewed_at,b.created_at) >= datetime('now','-30 days')))"; }
  if (q) { sql += ' AND (b.name LIKE ? OR b.subcategory LIKE ? OR b.description LIKE ?)'; args.push(`%${q}%`,`%${q}%`,`%${q}%`); }
  if (sort === 'rating') sql += ' ORDER BY b.rating DESC';
  else if (sort === 'reviews') sql += ' ORDER BY b.review_count DESC';
  else sql += featured ? " ORDER BY (b.source='self' AND b.featured=0) DESC, b.featured DESC, b.rating DESC" : ' ORDER BY b.featured DESC, b.rating DESC';
  res.json(db.prepare(sql).all(...args).map(withOpen));
});

app.get('/api/products', (req, res) => {
  const { deal, category, limit } = req.query;
  let sql = `SELECT p.*, b.name AS business, b.id AS business_id, b.color1, b.color2, b.rating AS biz_rating, c.slug AS category_slug
             FROM products p JOIN businesses b ON b.id=p.business_id JOIN categories c ON c.id=b.category_id
             WHERE b.status='approved'`;
  const args = [];
  if (deal) sql += ' AND p.mrp IS NOT NULL AND p.mrp>p.price';
  if (category) { const cs=catSlugs(category); sql += ` AND c.slug IN (${cs.map(()=>'?').join(',')})`; args.push(...cs); }
  sql += deal ? ' ORDER BY (p.mrp-p.price)*1.0/p.mrp DESC' : ' ORDER BY p.sort ASC, p.id ASC';
  if (limit) { sql += ' LIMIT ?'; args.push(Number(limit)); }
  res.json(db.prepare(sql).all(...args));
});
// Single product detail (for the customer product page)
app.get('/api/products/:id', (req, res) => {
  const p = db.prepare(`SELECT p.*, b.name AS business, b.id AS business_id, b.color1, b.color2,
      b.rating AS biz_rating, b.area_id, b.phone, b.whatsapp, c.slug AS category_slug, c.name AS category_name
      FROM products p JOIN businesses b ON b.id=p.business_id JOIN categories c ON c.id=b.category_id WHERE p.id=?`).get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Product not found' });
  p.related = db.prepare(`SELECT p2.*, b.name AS business, b.id AS business_id FROM products p2
      JOIN businesses b ON b.id=p2.business_id JOIN categories c ON c.id=b.category_id
      WHERE c.slug=? AND p2.id<>? ORDER BY RANDOM() LIMIT 8`).all(p.category_slug, p.id);
  res.json(p);
});
/* ---------- Live Google Places (real nearby shops + photos) ----------
   Uses GOOGLE_PLACES_API_KEY, or GOOGLE_MAPS_API_KEY, or the general GOOGLE_API_KEY (the Vercel
   project only has GOOGLE_API_KEY, which is why the live shop data went missing after the move).
   The key's Google Cloud project needs "Places API (New)" and "Geocoding API" enabled. */
const PLACES_KW = {
  'food-grocery':'best restaurants and supermarkets',
  'shopping':'shopping stores and boutiques',
  'services':'home repair and local services',
  'healthcare':'pharmacy clinic and hospital',
  'workers':'handyman and technicians',
  'transport':'taxi and auto stand',
};
const googleKey = () => process.env.GOOGLE_PLACES_API_KEY || process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_API_KEY || '';
const placesCache = new Map();  // key -> { t, data }
const PLACES_TTL = 6 * 60 * 60 * 1000;
app.get('/api/places', async (req, res) => {
  const key = googleKey();
  if (!key) return res.json([]);                       // no key → client uses seeded data
  const { category = '', area_id, q } = req.query;
  const area = area_id ? db.prepare('SELECT * FROM areas WHERE id=?').get(Number(area_id)) : null;
  const areaName = area ? area.name : 'Kunnamangalam';
  const district = (area && db.prepare('SELECT d.name FROM panchayaths p JOIN districts d ON d.id=p.district_id WHERE p.id=?').get(area.panchayath_id)?.name) || 'Kozhikode';
  const shopCat = SHOP_CATEGORIES.find(c=>c.slug===category);
  const kw = q || PLACES_KW[category] || (shopCat ? shopCat.subs.slice(0,3).join(' or ') : (category || 'local shops'));
  const textQuery = kw + ' near ' + areaName + ', ' + district + ', Kerala';
  const ck = `${category}|${area_id}|${q||''}`;
  const hit = placesCache.get(ck);
  if (hit && Date.now() - hit.t < PLACES_TTL) return res.json(hit.data);
  try {
    const body = { textQuery, maxResultCount: 16 };
    if (area && area.lat && area.lng) body.locationBias = { circle: { center: { latitude: area.lat, longitude: area.lng }, radius: 7000 } };
    const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.location,places.photos,places.primaryTypeDisplayName,places.currentOpeningHours.openNow,places.nationalPhoneNumber',
      },
      body: JSON.stringify(body),
    });
    if (!r.ok) { console.warn('Places API', r.status); return res.json([]); }
    const data = await r.json();
    const out = (data.places || []).map(p => ({
      id: 'g_' + p.id,
      place_id: p.id,
      source: 'google',
      name: p.displayName?.text || 'Local place',
      subcategory: p.primaryTypeDisplayName?.text || '',
      rating: p.rating || 0,
      review_count: p.userRatingCount || 0,
      address: p.formattedAddress || '',
      area_name: areaName,
      is_open: p.currentOpeningHours?.openNow ? 1 : 0,
      phone: p.nationalPhoneNumber || '',
      whatsapp: (p.nationalPhoneNumber || '').replace(/[^0-9]/g, ''),
      lat: p.location?.latitude, lng: p.location?.longitude,
      cover_url: p.photos?.[0]?.name ? '/api/place-photo?ref=' + encodeURIComponent(p.photos[0].name) : null,
      photos: (p.photos || []).slice(0, 6).map(ph => '/api/place-photo?ref=' + encodeURIComponent(ph.name) + '&w=800'),
    }));
    placesCache.set(ck, { t: Date.now(), data: out });
    res.json(out);
  } catch (e) { console.warn('places error', e.message); res.json([]); }
});
app.get('/api/place-photo', async (req, res) => {
  const key = googleKey(); const ref = req.query.ref;
  if (!key || !ref) return res.status(404).end();
  try {
    const w = Number(req.query.w) || 500;
    const url = `https://places.googleapis.com/v1/${ref}/media?maxHeightPx=${w}&maxWidthPx=${w}&key=${key}`;
    const r = await fetch(url);
    if (!r.ok) return res.status(404).end();
    res.set('Content-Type', r.headers.get('content-type') || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=86400');
    const buf = Buffer.from(await r.arrayBuffer());
    res.end(buf);
  } catch (e) { res.status(404).end(); }
});
app.get('/api/places/:id', async (req, res) => {
  // best-effort: return from cache by scanning cached lists
  const gid = req.params.id;
  for (const v of placesCache.values()) { const f = v.data.find(x => x.id === gid); if (f) return res.json(f); }
  res.status(404).json({ error: 'not found' });
});
app.get('/api/businesses/:id', (req, res) => {
  const b = db.prepare(`SELECT b.*, c.name AS category_name, c.slug AS category_slug, a.name AS area_name
    FROM businesses b JOIN categories c ON c.id=b.category_id LEFT JOIN areas a ON a.id=b.area_id WHERE b.id=?`).get(req.params.id);
  if (!b) return res.status(404).json({ error: 'Business not found' });
  // unapproved shops are visible only to their owner and admins
  if (b.status && b.status !== 'approved' && !(req.user && (req.user.id === b.owner_id || ['admin','super_admin'].includes(req.user.role))))
    return res.status(404).json({ error: 'Business not found' });
  const plan = planFor(b.plan_id);
  // Basic plan = listing only (company details + contact); no catalogue / ordering.
  const products = plan.products ? db.prepare('SELECT * FROM products WHERE business_id=? ORDER BY sort').all(b.id) : [];
  const services = plan.products ? db.prepare('SELECT * FROM services WHERE business_id=?').all(b.id) : [];
  const offers = db.prepare("SELECT * FROM offers WHERE business_id=? AND status='active'").all(b.id);
  const reviews = db.prepare("SELECT * FROM reviews WHERE business_id=? AND status='published' ORDER BY created_at DESC").all(b.id);
  res.json({ ...withOpen(b), products, services, offers, reviews,
    plan_name: plan.name, can_order: plan.products, can_chat: plan.chat,
    payment_methods: (b.payment_methods || 'cash').split(',').filter(Boolean), upi_id: b.upi_id || null });
});

/* ---------------- other catalogues ---------------- */
app.get('/api/services', (_req, res) => res.json(db.prepare(`SELECT s.*, b.name AS business, b.area_id, a.name AS area_name
  FROM services s JOIN businesses b ON b.id=s.business_id LEFT JOIN areas a ON a.id=b.area_id WHERE b.status='approved'`).all()));
app.get('/api/workers', (req, res) => {
  let sql = 'SELECT w.*, a.name AS area_name FROM workers w LEFT JOIN areas a ON a.id=w.area_id';
  res.json(db.prepare(sql).all());
});
app.get('/api/drivers', (req, res) => {
  const { type } = req.query;
  let sql = 'SELECT d.*, a.name AS area_name FROM drivers d LEFT JOIN areas a ON a.id=d.area_id';
  const args = [];
  if (type) { sql += ' WHERE d.service_type=?'; args.push(type); }
  res.json(db.prepare(sql).all(...args));
});
app.get('/api/offers', (_req, res) => res.json(db.prepare(`SELECT o.*, b.name AS business, b.area_id FROM offers o JOIN businesses b ON b.id=o.business_id WHERE o.status='active'`).all()));
app.get('/api/news', (_req, res) => res.json(db.prepare("SELECT * FROM news WHERE status='published' ORDER BY published_at DESC").all()));
app.get('/api/news/:id', (req, res) => { const n = db.prepare('SELECT * FROM news WHERE id=?').get(req.params.id); n ? res.json(n) : res.status(404).json({ error:'Not found' }); });
app.get('/api/events', (_req, res) => res.json(db.prepare('SELECT * FROM events ORDER BY start_date').all()));
app.get('/api/local-info', (_req, res) => res.json(db.prepare('SELECT * FROM local_info ORDER BY emergency DESC, category').all()));
app.get('/api/subscription-plans', (_req, res) => res.json(db.prepare('SELECT * FROM subscription_plans ORDER BY sort').all().map(p=>({...p,features:JSON.parse(p.features)}))));

/* ---------------- unified search ---------------- */
app.get('/api/search', (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json({ businesses: [], products: [], services: [], workers: [], drivers: [] });
  const like = `%${q}%`;
  res.json({
    businesses: db.prepare(`SELECT b.*, c.icon AS category_icon, a.name AS area_name FROM businesses b JOIN categories c ON c.id=b.category_id LEFT JOIN areas a ON a.id=b.area_id WHERE b.status='approved' AND (b.name LIKE ? OR b.subcategory LIKE ?) LIMIT 12`).all(like,like).map(withOpen),
    products: db.prepare('SELECT p.*, b.name AS business, b.id AS business_id FROM products p JOIN businesses b ON b.id=p.business_id WHERE p.name LIKE ? LIMIT 12').all(like),
    services: db.prepare('SELECT s.*, b.name AS business, b.id AS business_id FROM services s JOIN businesses b ON b.id=s.business_id WHERE s.name LIKE ? LIMIT 12').all(like),
    workers: db.prepare('SELECT * FROM workers WHERE name LIKE ? OR skills LIKE ? LIMIT 12').all(like,like),
    drivers: db.prepare('SELECT * FROM drivers WHERE name LIKE ? OR service_type LIKE ? LIMIT 12').all(like,like),
  });
});

/* ---------------- Ask Local Link (AI) ---------------- */
app.post('/api/ask', async (req, res) => {
  try { const lang = req.body && req.body.lang === 'en' ? 'en' : 'ml'; const out = await ask((req.body && req.body.query) || '', lang, req.body && req.body.fast);
    res.json(out); if (geminiKey() && out.answer && !(req.body && req.body.fast)) speakText(out.answer, lang).catch(() => {}); }  // start the voice now so /api/tts is ready
  catch (e) { res.status(500).json({ error: 'Assistant unavailable', detail: e.message }); }
});
app.get('/api/ai-status', (_req, res) => res.json({ openai: !!process.env.OPENAI_API_KEY || !!geminiKey(), gemini: !!geminiKey(), voice: !!geminiKey(), model: geminiKey() ? 'gemini' : (process.env.OPENAI_MODEL || 'gpt-4o-mini') }));
// spoken replies (Malayalam first) — Gemini TTS, same voice as VoiceBite
// quick health check for the voice setup (no secrets shown)
app.get('/api/voice-check', async (_req, res) => {
  if (!geminiKey()) return res.json({ key: false, ok: false, hint: 'Set GOOGLE_API_KEY on Render' });
  let tts = 'ok'; try { await speakText('ശരി', 'ml'); } catch (e) { tts = e.message.slice(0, 200); }
  res.json({ key: true, ok: tts === 'ok', tts, models: voiceModels() });
});
// real-time voice (Gemini Live): a one-use token + session setup for the phone
app.post('/api/live', async (req, res) => {
  if (!geminiKey()) return res.status(503).json({ error: 'Live voice needs GOOGLE_API_KEY' });
  try { res.json(await liveSession(req.body && req.body.lang, req.body && req.body.name)); }
  catch (e) { console.warn('Live session failed →', e.message.slice(0, 300)); res.status(502).json({ error: 'Live voice unavailable' }); }
});
app.post('/api/tts', async (req, res) => {
  if (!geminiKey()) return res.status(503).json({ error: 'Voice replies need GOOGLE_API_KEY on the server' });
  const { text, lang } = req.body || {};
  try { const wav = await speakText(text, lang === 'en' ? 'en' : 'ml'); res.set('Content-Type', 'audio/wav'); res.set('Cache-Control', 'private, max-age=3600'); res.end(wav); }
  catch (e) { console.warn('TTS failed →', e.message.slice(0,300)); res.status(502).json({ error: 'Could not generate voice' }); }
});
// speech -> text for phones whose browser can't recognise Malayalam
app.post('/api/stt', async (req, res) => {
  if (!geminiKey()) return res.status(503).json({ error: 'Voice input needs GOOGLE_API_KEY on the server' });
  const { audio, mime, lang } = req.body || {};
  if (!audio || audio.length > 6_000_000) return res.status(400).json({ error: 'Audio missing or too long' });
  try { res.json({ text: await transcribe(audio, mime, lang === 'en' ? 'en' : 'ml') }); }
  catch (e) { console.warn('STT failed →', e.message.slice(0,300)); res.status(502).json({ error: 'Could not understand the audio' }); }
});

/* ---------------- customer actions ---------------- */
app.get('/api/notifications', requireAuth, (req, res) =>
  res.json(db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC').all(req.user.id)));
app.get('/api/orders', requireAuth, (req, res) =>
  res.json(db.prepare('SELECT o.*, b.name AS business, b.emoji FROM orders o JOIN businesses b ON b.id=o.business_id WHERE o.customer_id=? ORDER BY o.created_at DESC').all(req.user.id)));
app.post('/api/enquiries', requireAuth, (req, res) => {
  const { business_id, message } = req.body || {};
  if (!business_id || !message) return res.status(400).json({ error: 'business_id and message required' });
  const info = db.prepare('INSERT INTO enquiries(customer_id,business_id,customer_name,message) VALUES (?,?,?,?)').run(req.user.id, business_id, req.user.name, message);
  res.json({ id: info.lastInsertRowid, ok: true });
});
app.post('/api/reviews', requireAuth, (req, res) => {
  const { business_id, rating, comment } = req.body || {};
  if (!business_id || !rating) return res.status(400).json({ error: 'business_id and rating required' });
  db.prepare('INSERT INTO reviews(business_id,user_id,author_name,rating,comment) VALUES (?,?,?,?,?)').run(business_id, req.user.id, req.user.name, rating, comment || '');
  const agg = db.prepare("SELECT AVG(rating) a, COUNT(*) c FROM reviews WHERE business_id=? AND status='published'").get(business_id);
  db.prepare('UPDATE businesses SET rating=ROUND(?,1), review_count=? WHERE id=?').run(agg.a, agg.c, business_id);
  res.json({ ok: true });
});
app.post('/api/orders', requireAuth, (req, res) => {
  const { business_id, total, item_summary, payment_method, items_json, fulfilment, address, note, discount } = req.body || {};
  const ful = fulfilment === 'pickup' ? 'pickup' : 'delivery';
  const shop = db.prepare('SELECT status FROM businesses WHERE id=?').get(Number(business_id));
  if (!shop) return res.status(404).json({ error: 'Shop not found' });
  if (shop.status !== 'approved') return res.status(400).json({ error: 'This shop is not taking orders right now.' });
  const info = db.prepare("INSERT INTO orders(customer_id,business_id,status,total,item_summary,payment_method,items_json,fulfilment,address,note,discount) VALUES (?,?,'pending',?,?,?,?,?,?,?,?)")
    .run(req.user.id, business_id, total || 0, item_summary || '', payment_method || 'cod', items_json ? JSON.stringify(items_json) : null, ful, address || null, note || null, Number(discount) || 0);
  try { db.prepare("INSERT INTO notifications(user_id,type,title,body) VALUES (?,?,?,?)").run(req.user.id, 'order', 'Order placed', `Order #LL-${10000 + Number(info.lastInsertRowid)} was sent to the shop.`); } catch {}
  res.json({ id: info.lastInsertRowid, ok: true });
});
// customer can cancel while the shop has not accepted yet
app.post('/api/orders/:id/cancel', requireAuth, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND customer_id=?').get(req.params.id, req.user.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  if (o.status !== 'pending') return res.status(400).json({ error: 'The shop has already accepted this order. Please contact them to cancel.' });
  db.prepare("UPDATE orders SET status='cancelled' WHERE id=?").run(o.id);
  try { db.prepare("INSERT INTO notifications(user_id,type,title,body) VALUES (?,?,?,?)").run(req.user.id, 'order', 'Order cancelled', `Order #LL-${10000 + o.id} was cancelled.`); } catch {}
  res.json({ ok: true });
});
// rate a completed order (1–5)
app.post('/api/orders/:id/rate', requireAuth, (req, res) => {
  const r = Math.max(1, Math.min(5, Number((req.body || {}).rating) || 0));
  const o = db.prepare('SELECT * FROM orders WHERE id=? AND customer_id=?').get(req.params.id, req.user.id);
  if (!o) return res.status(404).json({ error: 'Order not found' });
  db.prepare('UPDATE orders SET rating=? WHERE id=?').run(r, o.id);
  res.json({ ok: true });
});
// update own profile
app.patch('/api/me', requireAuth, (req, res) => {
  const { name, phone } = req.body || {};
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'Name is required' });
  if (name !== undefined) db.prepare('UPDATE users SET name=? WHERE id=?').run(String(name).trim().slice(0, 80), req.user.id);
  if (phone !== undefined) { try { db.prepare('UPDATE users SET phone=? WHERE id=?').run(String(phone).trim().slice(0, 20) || null, req.user.id); } catch (e) { return res.status(400).json({ error: 'That phone number is already in use' }); } }
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
  res.json({ user: publicUser(u) });
});
app.get('/api/saved', requireAuth, (req, res) => res.json(db.prepare('SELECT * FROM saved_items WHERE user_id=?').all(req.user.id)));
app.post('/api/saved', requireAuth, (req, res) => {
  const { entity_type, entity_id } = req.body || {};
  try { db.prepare('INSERT INTO saved_items(user_id,entity_type,entity_id) VALUES (?,?,?)').run(req.user.id, entity_type, entity_id); } catch {}
  res.json({ ok: true });
});

/* ---------------- partner ---------------- */
const partnerOnly = requireRole('business_partner');
function ownerBusinessIds(uid) { return db.prepare('SELECT id FROM businesses WHERE owner_id=?').all(uid).map(r => r.id); }

/* ---- subscription plan capabilities (single source of truth) ---- */
const PLAN = {
  1: { id:1, name:'Basic',    products:false, offers:0, chat:false, leads:0, highlight:false },
  2: { id:2, name:'Standard', products:true,  offers:0, chat:false, leads:0, highlight:false },
  3: { id:3, name:'Premium',  products:true,  offers:5, chat:true,  leads:10, highlight:true },
  4: { id:4, name:'Free Trial', products:true, offers:0, chat:false, leads:0, highlight:false }, // first 1,000 registrations · 3 months free
};
const planFor = (pid) => PLAN[pid] || PLAN[1];
const bizPlan = (businessId) => { const b = db.prepare('SELECT plan_id FROM businesses WHERE id=?').get(businessId); return planFor(b ? b.plan_id : 1); };
function topPlan(uid) { // best plan across a partner's businesses
  const rows = db.prepare('SELECT plan_id FROM businesses WHERE owner_id=?').all(uid);
  return rows.reduce((best, r) => (planFor(r.plan_id).id > best.id ? planFor(r.plan_id) : best), PLAN[1]);
}
const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toISOString().slice(0,10); };

app.get('/api/partner/overview', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id);
  if (!ids.length) return res.json({ businesses: [], stats: { orders:0, enquiries:0, revenue:0, views:0, products:0 }, recentOrders: [], recentEnquiries: [] });
  const ph = ids.map(()=>'?').join(',');
  const orders = db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(total),0) rev FROM orders WHERE business_id IN (${ph})`).get(...ids);
  const enq = db.prepare(`SELECT COUNT(*) c FROM enquiries WHERE business_id IN (${ph}) AND status='new'`).get(...ids);
  const prod = db.prepare(`SELECT COUNT(*) c FROM products WHERE business_id IN (${ph})`).get(...ids);
  const businesses = db.prepare(`SELECT b.*, c.name category_name FROM businesses b JOIN categories c ON c.id=b.category_id WHERE b.owner_id=?`).all(req.user.id).map(withOpen);
  const recentOrders = db.prepare(`SELECT o.*, b.name business FROM orders o JOIN businesses b ON b.id=o.business_id WHERE o.business_id IN (${ph}) ORDER BY o.created_at DESC LIMIT 6`).all(...ids);
  const recentEnquiries = db.prepare(`SELECT * FROM enquiries WHERE business_id IN (${ph}) ORDER BY created_at DESC LIMIT 6`).all(...ids);
  const plan = topPlan(req.user.id);
  const offersUsed = db.prepare(`SELECT COUNT(*) c FROM offers WHERE business_id IN (${ph}) AND date(start_date) >= date(?)`).get(...ids, monthStart()).c;
  const leadsUsed = db.prepare(`SELECT COUNT(*) c FROM lead_claims WHERE partner_id=? AND date(created_at) >= date(?)`).get(req.user.id, monthStart()).c;
  const unreadChats = db.prepare(`SELECT COUNT(*) c FROM chat_messages WHERE business_id IN (${ph}) AND sender='user' AND read_by_partner=0`).get(...ids).c;
  res.json({ businesses, stats: { orders: orders.c, revenue: orders.rev, enquiries: enq.c, products: prod.c, views: 1240 + orders.c*37 }, recentOrders, recentEnquiries,
    plan, usage: { offersUsed, offersLimit: plan.offers, leadsUsed, leadsLimit: plan.leads, unreadChats } });
});
app.get('/api/partner/analytics', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id);
  if (!ids.length) return res.json({ revenue7: [], byStatus: [], totalRevenue: 0, orderCount: 0, avgOrder: 0, topProducts: [] });
  const ph = ids.map(()=>'?').join(',');
  const all = db.prepare(`SELECT total, status, item_summary, created_at FROM orders WHERE business_id IN (${ph})`).all(...ids);
  // last 7 days revenue
  const days = [];
  for (let i = 6; i >= 0; i--) { const d = new Date(); d.setHours(0,0,0,0); d.setDate(d.getDate()-i);
    days.push({ key: d.toISOString().slice(0,10), label: d.toLocaleDateString('en',{weekday:'short'}), value: 0 }); }
  const byKey = Object.fromEntries(days.map(d=>[d.key,d]));
  all.forEach(o => { const k = (o.created_at||'').slice(0,10); if (byKey[k]) byKey[k].value += o.total||0; });
  const totalRevenue = all.reduce((s,o)=>s+(o.total||0),0);
  const byStatusMap = {}; all.forEach(o=>{ byStatusMap[o.status]=(byStatusMap[o.status]||0)+1; });
  const byStatus = Object.entries(byStatusMap).map(([label,value])=>({label,value}));
  // top products by frequency in order summaries (best-effort from historical text)
  const prods = db.prepare(`SELECT name FROM products WHERE business_id IN (${ph})`).all(...ids);
  const topProducts = prods.map(p=>({ name: p.name, count: all.filter(o=>(o.item_summary||'').toLowerCase().includes(p.name.toLowerCase())).length }))
    .filter(p=>p.count>0).sort((a,b)=>b.count-a.count).slice(0,5);
  res.json({ revenue7: days, byStatus, totalRevenue, orderCount: all.length, avgOrder: all.length?Math.round(totalRevenue/all.length):0, topProducts });
});
/* ── AI demand forecasting (DevX Nexus logic, src/forecast.js) ── */
function partnerForecastData(userId) {
  const ids = ownerBusinessIds(userId); if (!ids.length) return { products: [], orders: [] };
  const ph = ids.map(()=>'?').join(',');
  const products = db.prepare(`SELECT p.id, p.name, p.price, p.unit, p.image_url, p.business_id, b.name business, b.subcategory, c.name category_name
    FROM products p JOIN businesses b ON b.id=p.business_id JOIN categories c ON c.id=b.category_id WHERE p.business_id IN (${ph}) ORDER BY p.sort`).all(...ids);
  const orders = db.prepare(`SELECT * FROM orders WHERE business_id IN (${ph}) AND created_at >= datetime('now','-7 months')`).all(...ids);
  return { products, orders };
}
app.get('/api/partner/forecast', partnerOnly, (req, res) => {
  try {
    const { products, orders } = partnerForecastData(req.user.id);
    const board = demandBoard(products, orders);
    res.json({ products: board,
      summary: { units: board.reduce((s,p)=>s+p.qty,0), revenue: Math.round(board.reduce((s,p)=>s+p.revenue,0)),
        confidence: board.length ? Math.round(board.reduce((s,p)=>s+p.confidence,0)/board.length) : 0,
        rising: board.filter(p=>p.trendPct>=5).length, events: [...new Set(board.flatMap(p=>p.events))] } });
  } catch (e) { console.error('[forecast]', e.message); res.status(500).json({ error: 'Forecast failed' }); }
});
app.get('/api/partner/forecast/:productId', partnerOnly, (req, res) => {
  try {
    const { products, orders } = partnerForecastData(req.user.id);
    const p = products.find(x => x.id === Number(req.params.productId));
    if (!p) return res.status(404).json({ error: 'Product not found' });
    res.json(productReport(p, orders, { stock: req.query.stock }));
  } catch (e) { console.error('[forecast]', e.message); res.status(500).json({ error: 'Forecast failed' }); }
});
app.get('/api/partner/products', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id); if (!ids.length) return res.json([]);
  const ph = ids.map(()=>'?').join(',');
  res.json(db.prepare(`SELECT p.*, b.name business FROM products p JOIN businesses b ON b.id=p.business_id WHERE p.business_id IN (${ph}) ORDER BY p.sort`).all(...ids));
});
app.post('/api/partner/products', partnerOnly, (req, res) => {
  const { business_id, name, price, mrp, emoji, unit, description, image_url, promo_label } = req.body || {};
  if (!ownerBusinessIds(req.user.id).includes(Number(business_id))) return res.status(403).json({ error: 'Not your business' });
  const st = db.prepare('SELECT status FROM businesses WHERE id=?').get(Number(business_id));
  if (!st || st.status!=='approved') return res.status(403).json({ error: 'Your shop is under review. You can add products once it is approved.' });
  if (!bizPlan(Number(business_id)).products) return res.status(403).json({ error: 'Upgrade to the Standard plan to add products & services.' });
  const info = db.prepare('INSERT INTO products(business_id,name,description,price,mrp,emoji,image_url,promo_label,unit) VALUES (?,?,?,?,?,?,?,?,?)').run(business_id, name, description||'', price, mrp||null, emoji||'🛍️', image_url||null, promo_label||null, unit||'unit');
  res.json({ id: info.lastInsertRowid, ok: true });
});
function ownsProduct(uid, pid){ const p = db.prepare('SELECT business_id FROM products WHERE id=?').get(Number(pid)); return p && ownerBusinessIds(uid).includes(p.business_id); }
app.patch('/api/partner/products/:id', partnerOnly, (req, res) => {
  if (!ownsProduct(req.user.id, req.params.id)) return res.status(403).json({ error: 'Not your product' });
  const allow = ['name','price','mrp','unit','stock_status','image_url','promo_label','description'];
  const sets = [], vals = [];
  for (const k of allow) if (k in (req.body||{})) { sets.push(`${k}=?`); vals.push(req.body[k] === '' ? null : req.body[k]); }
  if (!sets.length) return res.json({ ok: true });
  vals.push(Number(req.params.id));
  db.prepare(`UPDATE products SET ${sets.join(',')} WHERE id=?`).run(...vals);
  res.json({ ok: true });
});
app.delete('/api/partner/products/:id', partnerOnly, (req, res) => {
  if (!ownsProduct(req.user.id, req.params.id)) return res.status(403).json({ error: 'Not your product' });
  db.prepare('DELETE FROM products WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
});
// Partner-managed promotions/offers for their own business
app.get('/api/partner/offers', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id); if (!ids.length) return res.json([]);
  const ph = ids.map(()=>'?').join(',');
  res.json(db.prepare(`SELECT o.*, b.name business FROM offers o JOIN businesses b ON b.id=o.business_id WHERE o.business_id IN (${ph}) ORDER BY o.id DESC`).all(...ids));
});
app.post('/api/partner/offers', partnerOnly, (req, res) => {
  const { business_id, title, description, discount_label, code, color1, color2 } = req.body || {};
  if (!ownerBusinessIds(req.user.id).includes(Number(business_id))) return res.status(403).json({ error: 'Not your business' });
  const plan = bizPlan(Number(business_id));
  if (!plan.offers) return res.status(403).json({ error: 'Promotions are a Premium feature. Upgrade to run offers.' });
  const used = db.prepare("SELECT COUNT(*) c FROM offers WHERE business_id=? AND date(start_date) >= date(?)").get(Number(business_id), monthStart()).c;
  if (used >= plan.offers) return res.status(403).json({ error: `You've used all ${plan.offers} promotions for this month.` });
  if (!title || !discount_label) return res.status(400).json({ error: 'Title and discount are required' });
  const info = db.prepare(`INSERT INTO offers(business_id,title,description,discount_label,code,color1,color2,start_date,end_date,status)
    VALUES (?,?,?,?,?,?,?,date('now'),date('now','+30 days'),'active')`)
    .run(business_id, title, description||'', discount_label, (code||'').toUpperCase()||null, color1||'#12A594', color2||'#0C6E64');
  res.json({ id: info.lastInsertRowid, ok: true });
});
app.delete('/api/partner/offers/:id', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id);
  const off = db.prepare('SELECT * FROM offers WHERE id=?').get(Number(req.params.id));
  if (!off || !ids.includes(off.business_id)) return res.status(403).json({ error: 'Not your offer' });
  db.prepare('DELETE FROM offers WHERE id=?').run(off.id);
  res.json({ ok: true });
});
// Partner business settings (payment methods, UPI, contact, hours, description)
app.get('/api/partner/businesses', partnerOnly, (req, res) => {
  res.json(db.prepare(`SELECT b.*, c.name category_name FROM businesses b JOIN categories c ON c.id=b.category_id WHERE b.owner_id=?`).all(req.user.id).map(withOpen));
});
app.patch('/api/partner/businesses/:id', partnerOnly, (req, res) => {
  const id = Number(req.params.id);
  if (!ownerBusinessIds(req.user.id).includes(id)) return res.status(403).json({ error: 'Not your business' });
  const b = req.body || {};
  const allow = ['payment_methods','upi_id','phone','whatsapp','address','description','open_min','close_min','cover_url',
    'name','subcategory','pincode','landmark','gstin','fssai','trade_license','contact_email','logo_url'];
  const bad = (error, field) => res.status(400).json({ error, field });
  if ('name' in b && !String(b.name||'').trim()) return bad('Business name cannot be empty.','name');
  if (b.pincode && !/^\d{6}$/.test(String(b.pincode).trim())) return bad('PIN code must be 6 digits.','pincode');
  if (b.gstin && !/^[0-9A-Za-z]{15}$/.test(String(b.gstin).trim())) return bad('GSTIN should be 15 letters/numbers.','gstin');
  if (b.contact_email && !/^\S+@\S+\.\S+$/.test(String(b.contact_email).trim())) return bad('Please enter a valid email address.','contact_email');
  for (const k of ['cover_url','logo_url']) if (b[k] && !/^(https?:\/\/|\/api\/photo\/[0-9a-f]{64}$|data:image\/(jpeg|png|webp);base64,)/.test(String(b[k]))) return bad('That photo could not be saved.',k);
  for (const k of ['open_min','close_min']) if (k in b && !(Number(b[k])>=0 && Number(b[k])<=1439)) return bad('Please enter a valid time.',k);
  const sets = [], vals = [];
  for (const k of allow) if (k in b) { let v = b[k]; if (typeof v === 'string') v = v.trim(); if (k==='gstin' && v) v = String(v).toUpperCase(); sets.push(`${k}=?`); vals.push(v === '' ? null : v); }
  if ('special_hours' in b) { sets.push('special_hours=?'); vals.push(JSON.stringify(cleanSpecialHours(b.special_hours))); }
  if (!sets.length) return res.json({ ok: true });
  vals.push(id);
  db.prepare(`UPDATE businesses SET ${sets.join(',')} WHERE id=?`).run(...vals);
  res.json({ ok: true });
});

app.get('/api/partner/orders', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id); if (!ids.length) return res.json([]);
  const ph = ids.map(()=>'?').join(',');
  res.json(db.prepare(`SELECT o.*, b.name business, u.name customer FROM orders o JOIN businesses b ON b.id=o.business_id LEFT JOIN users u ON u.id=o.customer_id WHERE o.business_id IN (${ph}) ORDER BY o.created_at DESC`).all(...ids));
});
const ORDER_FLOW = { pending:['accepted','rejected'], accepted:['preparing'], preparing:['ready'], ready:['out_for_delivery','completed'], out_for_delivery:['completed'] };
app.post('/api/partner/orders/:id/status', partnerOnly, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(req.params.id);
  if (!o || !ownerBusinessIds(req.user.id).includes(o.business_id)) return res.status(403).json({ error: 'Not allowed' });
  const next = req.body?.status;
  if (!(ORDER_FLOW[o.status] || []).includes(next)) return res.status(400).json({ error: `Cannot move ${o.status} → ${next}` });
  db.prepare('UPDATE orders SET status=? WHERE id=?').run(next, o.id);
  res.json({ ok: true, status: next });
});
app.get('/api/partner/enquiries', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id); if (!ids.length) return res.json([]);
  const ph = ids.map(()=>'?').join(',');
  res.json(db.prepare(`SELECT e.*, b.name business FROM enquiries e JOIN businesses b ON b.id=e.business_id WHERE e.business_id IN (${ph}) ORDER BY e.created_at DESC`).all(...ids));
});

/* ---------------- customer ↔ store chat (Premium businesses) ---------------- */
app.get('/api/chat/:businessId', requireAuth, (req, res) => {
  const bid = Number(req.params.businessId);
  const b = db.prepare('SELECT id, name, plan_id FROM businesses WHERE id=?').get(bid);
  if (!b) return res.status(404).json({ error: 'Business not found' });
  const msgs = db.prepare('SELECT * FROM chat_messages WHERE business_id=? AND user_id=? ORDER BY id').all(bid, req.user.id);
  db.prepare("UPDATE chat_messages SET read_by_user=1 WHERE business_id=? AND user_id=? AND sender='partner' AND read_by_user=0").run(bid, req.user.id);
  res.json({ business: { id: b.id, name: b.name }, chat_enabled: planFor(b.plan_id).chat, messages: msgs });
});
app.post('/api/chat/:businessId', requireAuth, (req, res) => {
  const bid = Number(req.params.businessId);
  const b = db.prepare('SELECT id, plan_id FROM businesses WHERE id=?').get(bid);
  if (!b) return res.status(404).json({ error: 'Business not found' });
  if (!planFor(b.plan_id).chat) return res.status(403).json({ error: 'This store is not on a plan that supports chat.' });
  const body = (req.body?.body || '').trim();
  if (!body) return res.status(400).json({ error: 'Message is empty' });
  const info = db.prepare("INSERT INTO chat_messages(business_id,user_id,sender,body,read_by_user,read_by_partner) VALUES (?,?,'user',?,1,0)").run(bid, req.user.id, body);
  res.json({ id: info.lastInsertRowid, ok: true });
});
app.get('/api/partner/chats', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id); if (!ids.length) return res.json([]);
  const ph = ids.map(()=>'?').join(',');
  const rows = db.prepare(`SELECT m.business_id, m.user_id, b.name business, u.name customer,
      MAX(m.id) lastId, SUM(CASE WHEN m.sender='user' AND m.read_by_partner=0 THEN 1 ELSE 0 END) unread
    FROM chat_messages m JOIN businesses b ON b.id=m.business_id LEFT JOIN users u ON u.id=m.user_id
    WHERE m.business_id IN (${ph}) GROUP BY m.business_id, m.user_id ORDER BY lastId DESC`).all(...ids);
  const withLast = rows.map(r => { const last = db.prepare('SELECT body, sender, created_at FROM chat_messages WHERE id=?').get(r.lastId); return { ...r, last }; });
  res.json(withLast);
});
app.get('/api/partner/chats/:userId', partnerOnly, (req, res) => {
  const bid = Number(req.query.business_id);
  if (!ownerBusinessIds(req.user.id).includes(bid)) return res.status(403).json({ error: 'Not your business' });
  const uid = Number(req.params.userId);
  const msgs = db.prepare('SELECT * FROM chat_messages WHERE business_id=? AND user_id=? ORDER BY id').all(bid, uid);
  db.prepare("UPDATE chat_messages SET read_by_partner=1 WHERE business_id=? AND user_id=? AND sender='user' AND read_by_partner=0").run(bid, uid);
  const u = db.prepare('SELECT name FROM users WHERE id=?').get(uid);
  res.json({ customer: u ? u.name : 'Customer', messages: msgs });
});
app.post('/api/partner/chats/:userId', partnerOnly, (req, res) => {
  const bid = Number(req.body?.business_id);
  if (!ownerBusinessIds(req.user.id).includes(bid)) return res.status(403).json({ error: 'Not your business' });
  const body = (req.body?.body || '').trim(); if (!body) return res.status(400).json({ error: 'Message is empty' });
  const info = db.prepare("INSERT INTO chat_messages(business_id,user_id,sender,body,read_by_user,read_by_partner) VALUES (?,?,'partner',?,0,1)").run(bid, Number(req.params.userId), body);
  res.json({ id: info.lastInsertRowid, ok: true });
});

/* ---------------- leads (searches + bulk requirements → premium partners) ---------------- */
app.post('/api/leads', requireAuth, (req, res) => {
  const { type, category_id, area_id, query, message, budget } = req.body || {};
  const info = db.prepare('INSERT INTO leads(type,user_id,user_name,user_phone,category_id,area_id,query,message,budget) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(type === 'bulk' ? 'bulk' : 'enquiry', req.user.id, req.user.name, req.user.phone || null, category_id || null, area_id || null, query || null, message || null, budget || null);
  res.json({ id: info.lastInsertRowid, ok: true });
});
app.post('/api/leads/search', requireAuth, (req, res) => {
  const q = (req.body?.query || '').trim(); if (q.length < 3) return res.json({ ok: false });
  // de-dupe: skip if the same user logged the same query in the last 6 hours
  const dup = db.prepare("SELECT id FROM leads WHERE user_id=? AND type='search' AND lower(query)=lower(?) AND created_at >= datetime('now','-6 hours')").get(req.user.id, q);
  if (dup) return res.json({ ok: true, deduped: true });
  db.prepare('INSERT INTO leads(type,user_id,user_name,user_phone,category_id,area_id,query) VALUES (?,?,?,?,?,?,?)')
    .run('search', req.user.id, req.user.name, req.user.phone || null, req.body?.category_id || null, req.body?.area_id || null, q);
  res.json({ ok: true });
});
app.get('/api/partner/leads', partnerOnly, (req, res) => {
  const plan = topPlan(req.user.id);
  if (!plan.leads) return res.json({ plan, leads: [], used: 0, limit: 0, locked: true });
  const cats = [...new Set(db.prepare('SELECT category_id FROM businesses WHERE owner_id=?').all(req.user.id).map(r => r.category_id))];
  const catPh = cats.length ? cats.map(()=>'?').join(',') : 'NULL';
  const rows = db.prepare(`SELECT l.* FROM leads l WHERE (l.category_id IN (${catPh}) OR l.category_id IS NULL)
    AND l.status='new' AND l.created_at >= datetime('now','-30 days') ORDER BY l.created_at DESC LIMIT 40`).all(...cats);
  const myClaims = new Set(db.prepare('SELECT lead_id FROM lead_claims WHERE partner_id=?').all(req.user.id).map(r => r.lead_id));
  const used = db.prepare("SELECT COUNT(*) c FROM lead_claims WHERE partner_id=? AND date(created_at) >= date(?)").get(req.user.id, monthStart()).c;
  const leads = rows.map(l => {
    const claimed = myClaims.has(l.id);
    return claimed ? l : { ...l, user_phone: null, user_name: (l.user_name||'Customer').split(' ')[0] + ' ••', locked: true };
  });
  res.json({ plan, leads, used, limit: plan.leads });
});
app.post('/api/partner/leads/:id/claim', partnerOnly, (req, res) => {
  const plan = topPlan(req.user.id);
  if (!plan.leads) return res.status(403).json({ error: 'Leads are a Premium feature.' });
  const lead = db.prepare('SELECT * FROM leads WHERE id=?').get(Number(req.params.id));
  if (!lead) return res.status(404).json({ error: 'Lead not found' });
  const already = db.prepare('SELECT id FROM lead_claims WHERE lead_id=? AND partner_id=?').get(lead.id, req.user.id);
  if (already) return res.json({ ok: true, lead });
  const used = db.prepare("SELECT COUNT(*) c FROM lead_claims WHERE partner_id=? AND date(created_at) >= date(?)").get(req.user.id, monthStart()).c;
  if (used >= plan.leads) return res.status(403).json({ error: `You've used all ${plan.leads} leads for this month.` });
  const biz = db.prepare('SELECT id FROM businesses WHERE owner_id=? LIMIT 1').get(req.user.id);
  db.prepare('INSERT INTO lead_claims(lead_id,partner_id,business_id) VALUES (?,?,?)').run(lead.id, req.user.id, biz ? biz.id : null);
  res.json({ ok: true, lead });
});

/* ---------------- admin ---------------- */
const adminOnly = requireRole('admin');
// a number that changes whenever any saved data changes, so the admin app can refresh itself cheaply
app.get('/api/admin/pulse', adminOnly, (_req, res) => res.json({ v: MONGO ? storeVersion() : db.prepare('SELECT total_changes() c').get().c }));
app.get('/api/admin/overview', adminOnly, (_req, res) => {
  const one = (q) => db.prepare(q).get().c;
  const stats = {
    users: one('SELECT COUNT(*) c FROM users'),
    businesses: one("SELECT COUNT(*) c FROM businesses WHERE status='approved'"),
    pending: one("SELECT COUNT(*) c FROM businesses WHERE status='pending'"),
    orders: one('SELECT COUNT(*) c FROM orders'),
    revenue: db.prepare("SELECT COALESCE(SUM(total),0) c FROM orders WHERE status='completed'").get().c,
    reviews: one('SELECT COUNT(*) c FROM reviews'),
    news: one("SELECT COUNT(*) c FROM news WHERE status='published'"),
    events: one('SELECT COUNT(*) c FROM events'),
    leads: one('SELECT COUNT(*) c FROM leads'),
    premium: one('SELECT COUNT(*) c FROM businesses WHERE plan_id=3'),
    ads: one("SELECT COUNT(*) c FROM advertisements WHERE status='active'"),
  };
  const byCategory = db.prepare(`SELECT c.name label, COUNT(b.id) value FROM categories c LEFT JOIN businesses b ON b.category_id=c.id WHERE c.kind='business' GROUP BY c.id HAVING value>0 ORDER BY value DESC`).all();
  const ordersByStatus = db.prepare('SELECT status label, COUNT(*) value FROM orders GROUP BY status').all();
  const topRated = db.prepare("SELECT name, rating, review_count FROM businesses WHERE status='approved' ORDER BY rating DESC LIMIT 5").all();
  const pendingList = db.prepare(`SELECT b.id, b.name, b.subcategory, a.name area, b.created_at, b.source FROM businesses b LEFT JOIN areas a ON a.id=b.area_id WHERE b.status='pending' ORDER BY b.created_at DESC LIMIT 20`).all();
  res.json({ stats, byCategory, ordersByStatus, topRated, pendingList });
});
/* ── UX funnel tracking (anonymous, a handful of event names) ── */
const UX_EVENTS = new Set(['app_open','search','shop_view','add_to_cart','view_cart','checkout_start','order_placed','ask_used','ask_result_tap']);
app.post('/api/track', async (req, res) => {
  const { name, session, meta } = req.body || {};
  if (!UX_EVENTS.has(name)) return res.status(400).json({ error: 'Unknown event' });
  const ev = [name, String(session||'').slice(0,40), req.user ? req.user.id : null, meta ? JSON.stringify(meta).slice(0,300) : null];
  try { if (MONGO) await trackEvent(...ev); else db.prepare('INSERT INTO ux_events(name,session,user_id,meta) VALUES (?,?,?,?)').run(...ev); } catch (e) {}
  res.json({ ok: true });
});
app.get('/api/admin/funnel', adminOnly, async (req, res) => {
  const days = Math.min(90, Number(req.query.days) || 30);
  const rows = MONGO ? await funnelRows(days).catch(() => []) : db.prepare(`SELECT name, COUNT(DISTINCT session) sessions, COUNT(*) events FROM ux_events WHERE created_at >= datetime('now', ?) GROUP BY name`).all(`-${days} days`);
  const by = Object.fromEntries(rows.map(r => [r.name, r]));
  const step = (k, label) => ({ key: k, label, sessions: by[k] ? by[k].sessions : 0 });
  res.json({ days,
    shopping: [step('app_open','Opened app'), step('search','Searched'), step('shop_view','Viewed a shop'), step('add_to_cart','Added to cart'), step('checkout_start','Started checkout'), step('order_placed','Placed order')],
    ask: [step('ask_used','Used Ask'), step('ask_result_tap','Tapped a result')] });
});
/* ── Admin global search ── */
app.get('/api/admin/search', adminOnly, (req, res) => {
  const q = String(req.query.q || '').trim(); if (q.length < 2) return res.json({ businesses: [], users: [], orders: [] });
  const like = '%' + q + '%';
  res.json({
    businesses: db.prepare(`SELECT id, name, subcategory, status FROM businesses WHERE name LIKE ? OR subcategory LIKE ? LIMIT 6`).all(like, like),
    users: db.prepare(`SELECT id, name, email, phone, role FROM users WHERE name LIKE ? OR email LIKE ? OR phone LIKE ? LIMIT 6`).all(like, like, like),
    orders: db.prepare(`SELECT o.id, b.name business, o.total, o.status FROM orders o JOIN businesses b ON b.id=o.business_id WHERE CAST(o.id+1000 AS TEXT) LIKE ? OR o.item_summary LIKE ? OR b.name LIKE ? ORDER BY o.id DESC LIMIT 6`).all(like, like, like),
  });
});
const ADMIN_TABLES = {
  businesses: `SELECT b.id, b.name, c.name category, a.name area, b.rating, b.verification_status, b.status, COALESCE(b.source,'admin') source FROM businesses b JOIN categories c ON c.id=b.category_id LEFT JOIN areas a ON a.id=b.area_id`,
  users: `SELECT id, name, email, phone, role, created_at FROM users`,
  categories: `SELECT id, name, slug, kind, sort, active FROM categories`,
  products: `SELECT p.id, p.name, b.name business, p.price, p.stock_status FROM products p JOIN businesses b ON b.id=p.business_id`,
  reviews: `SELECT r.id, r.author_name, b.name business, r.rating, r.comment, r.status, r.created_at FROM reviews r JOIN businesses b ON b.id=r.business_id`,
  orders: `SELECT o.id, b.name business, o.total, o.status, o.created_at FROM orders o JOIN businesses b ON b.id=o.business_id`,
  news: `SELECT id, title, category, status, published_at FROM news`,
  events: `SELECT id, title, venue, start_date FROM events`,
  offers: `SELECT o.id, o.title, b.name business, o.discount_label, o.status FROM offers o JOIN businesses b ON b.id=o.business_id`,
  workers: `SELECT w.id, w.name, c.name category, a.name area, w.rate, w.available FROM workers w LEFT JOIN categories c ON c.id=w.category_id LEFT JOIN areas a ON a.id=w.area_id`,
  drivers: `SELECT d.id, d.name, d.service_type, d.vehicle_model, a.name area, d.available FROM drivers d LEFT JOIN areas a ON a.id=d.area_id`,
  local_info: `SELECT l.id, l.name, l.category, l.phone, a.name area, l.emergency FROM local_info l LEFT JOIN areas a ON a.id=l.area_id`,
  subscription_plans: `SELECT id, name, price, period, tagline, popular FROM subscription_plans`,
  services: `SELECT s.id, s.name, b.name business, b.status business_status, s.starting_price, s.pricing_type, s.available FROM services s LEFT JOIN businesses b ON b.id=s.business_id`,
  leads: `SELECT l.id, l.type, l.user_name, l.user_phone, c.name category, a.name area, COALESCE(l.query,l.message) detail, l.budget, l.status, l.created_at FROM leads l LEFT JOIN categories c ON c.id=l.category_id LEFT JOIN areas a ON a.id=l.area_id`,
  advertisements: `SELECT ad.id, ad.title, ad.placement, b.name business, ad.status, ad.impressions, ad.clicks, ad.start_date, ad.end_date FROM advertisements ad LEFT JOIN businesses b ON b.id=ad.business_id`,
};
app.get('/api/admin/table/:name', adminOnly, (req, res) => {
  const base = ADMIN_TABLES[req.params.name];
  if (!base) return res.status(404).json({ error: 'Unknown table' });
  // cap huge tables (25k+ businesses) so the admin page stays fast; use admin search for older rows
  const limit = Math.min(5000, Math.max(50, Number(req.query.limit) || 1000));
  res.json(db.prepare(base + ' ORDER BY 1 DESC LIMIT ?').all(limit));
});
app.get('/api/admin/businesses/:id/full', adminOnly, (req, res) => {
  const id = req.params.id;
  const b = db.prepare(`SELECT b.*, c.name category_name, a.name area_name, u.name owner_name, sp.name plan_name
    FROM businesses b LEFT JOIN categories c ON c.id=b.category_id LEFT JOIN areas a ON a.id=b.area_id
    LEFT JOIN users u ON u.id=b.owner_id LEFT JOIN subscription_plans sp ON sp.id=b.plan_id WHERE b.id=?`).get(id);
  if (!b) return res.status(404).json({ error: 'Not found' });
  res.json({
    business: b,
    products: db.prepare('SELECT * FROM products WHERE business_id=? ORDER BY sort').all(id),
    services: db.prepare('SELECT * FROM services WHERE business_id=?').all(id),
    offers: db.prepare('SELECT * FROM offers WHERE business_id=? ORDER BY id DESC').all(id),
    reviews: db.prepare('SELECT * FROM reviews WHERE business_id=? ORDER BY created_at DESC').all(id),
    orders: db.prepare('SELECT * FROM orders WHERE business_id=? ORDER BY created_at DESC').all(id),
  });
});
app.post('/api/admin/businesses/:id/status', adminOnly, (req, res) => {
  const { status } = req.body || {};
  if (!['approved','pending','rejected','suspended'].includes(status)) return res.status(400).json({ error: 'Bad status' });
  db.prepare('UPDATE businesses SET status=? WHERE id=?').run(status, req.params.id);
  // keep self-registered partners' verification + inbox in sync with quick approvals
  const sb = db.prepare("SELECT name, owner_id FROM businesses WHERE id=? AND source='self'").get(req.params.id);
  if (sb) {
    db.prepare("UPDATE businesses SET verification_status=?, reviewed_at=datetime('now') WHERE id=?").run(status==='approved'?'verified':status==='pending'?'pending':'rejected', req.params.id);
    if (sb.owner_id && status==='approved') db.prepare("INSERT INTO notifications(user_id,type,title,body) VALUES (?,?,?,?)").run(sb.owner_id,'announcement',`${sb.name} is live!`,'Your shop is approved and now visible to customers on Local Link.');
  }
  res.json({ ok: true });
});
app.post('/api/admin/reviews/:id/status', adminOnly, (req, res) => {
  const { status } = req.body || {};
  db.prepare('UPDATE reviews SET status=? WHERE id=?').run(status, req.params.id);
  res.json({ ok: true });
});
app.post('/api/admin/categories/:id/toggle', adminOnly, (req, res) => {
  db.prepare('UPDATE categories SET active = 1-active WHERE id=?').run(req.params.id);
  res.json({ ok: true });
});
// Admin creates a partner login (hashed password) and optionally links it to a business.
app.post('/api/admin/partners', adminOnly, (req, res) => {
  let { name, email, phone, password, business_id, plan_id } = req.body || {};
  name=(name||'').trim(); email=(email||'').trim().toLowerCase(); phone=(phone||'').trim();
  if (!name || !email || !phone) return res.status(400).json({ error: 'Name, email and phone are required.' });
  password = String(password||'').trim(); // partners sign in with a 4-digit PIN
  if (!/^\d{4}$/.test(password)) return res.status(400).json({ error: 'The partner PIN must be 4 digits.' });
  if (db.prepare('SELECT id FROM users WHERE email=? OR phone=?').get(email, phone)) return res.status(409).json({ error: 'A user already exists with this email or phone.' });
  const hash = bcrypt.hashSync(password, 10);
  const info = db.prepare("INSERT INTO users(name,email,phone,password_hash,role,avatar_color) VALUES (?,?,?,?,'business_partner','#0B5A55')").run(name, email, phone, hash);
  const uid = info.lastInsertRowid;
  if (business_id) { // link an existing business to this partner
    db.prepare('UPDATE businesses SET owner_id=?' + (plan_id?', plan_id=?':'') + ' WHERE id=?')
      .run(...(plan_id ? [uid, Number(plan_id), Number(business_id)] : [uid, Number(business_id)]));
  }
  res.json({ ok: true, user: { id: uid, name, email, phone }, credentials: { email, phone, password } });
});

/* ---------------- admin: notification centre (new partner registrations) ---------------- */
app.get('/api/admin/inbox', adminOnly, (req, res) => {
  const items = db.prepare(`SELECT id,type,title,body,read,created_at FROM notifications WHERE user_id=? AND type='partner_application' ORDER BY created_at DESC, id DESC LIMIT 50`).all(req.user.id);
  const unread = db.prepare(`SELECT COUNT(*) c FROM notifications WHERE user_id=? AND type='partner_application' AND read=0`).get(req.user.id).c;
  const pending = db.prepare("SELECT COUNT(*) c FROM businesses WHERE source='self' AND status='pending'").get().c;
  res.json({ items, unread, pending });
});
app.post('/api/admin/inbox/read', adminOnly, (req, res) => {
  const id = Number((req.body||{}).id);
  if (id) db.prepare("UPDATE notifications SET read=1 WHERE id=? AND user_id=?").run(id, req.user.id);
  else db.prepare("UPDATE notifications SET read=1 WHERE user_id=? AND type='partner_application'").run(req.user.id);
  res.json({ ok: true });
});

/* ---------------- admin: partner registrations ---------------- */
const PA_COLS = `b.id, b.name, b.subcategory, b.status, b.verification_status, b.created_at, b.reviewed_at, b.review_note,
      b.phone, b.whatsapp, b.address, b.pincode, b.landmark, b.gstin, b.fssai, b.trade_license, b.delivery_mode, b.delivery_radius_km,
      b.association, b.payment_methods, b.upi_id, b.open_min, b.close_min, b.description, b.contact_name, b.contact_email,
      b.partner_type, b.reg_details, b.cover_url, b.logo_url,
      c.name category, a.name area, sp.name plan, u.id user_id, u.name owner, u.email owner_email, u.phone owner_phone,
      (SELECT COUNT(*) FROM products p WHERE p.business_id=b.id) products`;
const PA_FROM = `FROM businesses b LEFT JOIN categories c ON c.id=b.category_id LEFT JOIN areas a ON a.id=b.area_id
    LEFT JOIN subscription_plans sp ON sp.id=b.plan_id LEFT JOIN users u ON u.id=b.owner_id`;
// List view: light rows (no photos), search + pagination so it stays fast with hundreds of registrations.
app.get('/api/admin/partner-applications', adminOnly, (req, res) => {
  const st = ['pending','approved','rejected','suspended','all'].includes(req.query.status) ? req.query.status : 'pending';
  const q = String(req.query.q||'').trim().slice(0,60), per = Math.min(100, Math.max(5, Number(req.query.per)||25)), page = Math.max(1, Number(req.query.page)||1);
  const where = [`b.source='self'`], args = [];
  if (st!=='all') { where.push('b.status=?'); args.push(st); }
  if (q) { where.push('(b.name LIKE ? OR u.name LIKE ? OR u.phone LIKE ? OR b.subcategory LIKE ? OR b.reg_details LIKE ?)'); const l=`%${q}%`; args.push(l,l,l,l,l); }
  const W = 'WHERE '+where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) c ${PA_FROM} ${W}`).get(...args).c;
  const rows = db.prepare(`SELECT b.id, b.name, b.subcategory, b.status, b.created_at, b.partner_type, b.reg_details, c.name category, a.name area, sp.name plan,
      u.name owner, u.phone owner_phone ${PA_FROM} ${W} ORDER BY b.created_at DESC, b.id DESC LIMIT ? OFFSET ?`).all(...args, per, (page-1)*per)
    .map(r => { let x={}; try{ x=JSON.parse(r.reg_details||'{}')||{}; }catch(e){} delete r.reg_details;
      return { ...r, district: x.district||'', local_body: x.local_body||'', locality: x.locality||'', category: x.category_other || x.service_category || r.category }; });
  const counts = Object.fromEntries(db.prepare("SELECT status, COUNT(*) c FROM businesses WHERE source='self' GROUP BY status").all().map(r=>[r.status,r.c]));
  res.json({ rows, counts, total, page, per, pages: Math.max(1, Math.ceil(total/per)) });
});
app.get('/api/admin/partner-applications/:id', adminOnly, (req, res) => {
  const r = db.prepare(`SELECT ${PA_COLS} ${PA_FROM} WHERE b.id=? AND b.source='self'`).get(Number(req.params.id));
  if (!r) return res.status(404).json({ error:'Not found' });
  res.json(r);
});
app.post('/api/admin/partner-applications/:id/decision', adminOnly, (req, res) => {
  const { status, note } = req.body || {};
  if (!['approved','rejected','suspended','pending'].includes(status)) return res.status(400).json({ error:'Bad status' });
  if (status==='rejected' && !String(note||'').trim()) return res.status(400).json({ error:'Please add a reason so the partner knows what to fix.' });
  const b = db.prepare('SELECT id,name,owner_id FROM businesses WHERE id=?').get(req.params.id);
  if (!b) return res.status(404).json({ error:'Not found' });
  const ver = status==='approved' ? 'verified' : status==='pending' ? 'pending' : 'rejected';
  db.prepare("UPDATE businesses SET status=?, verification_status=?, review_note=?, reviewed_at=datetime('now') WHERE id=?").run(status, ver, String(note||'').trim()||null, b.id);
  if (b.owner_id) {
    const msg = { approved:[`${b.name} is live!`,'Your shop is approved and now visible to customers on Local Link.'],
      rejected:['Application needs changes', `${b.name}: ${String(note).trim()}`], suspended:['Shop suspended', `${b.name} has been suspended.${note?' '+note:''}`],
      pending:['Application under review', `${b.name} is back under review.`] }[status];
    db.prepare("INSERT INTO notifications(user_id,type,title,body) VALUES (?,?,?,?)").run(b.owner_id,'announcement',msg[0],msg[1]);
  }
  res.json({ ok:true });
});
// Partner fixes details after a rejection and resubmits
app.post('/api/partner/application/resubmit', partnerOnly, (req, res) => {
  const ids = ownerBusinessIds(req.user.id); const id = Number((req.body||{}).business_id) || ids[0];
  if (!ids.includes(id)) return res.status(403).json({ error:'Not your business' });
  const b = req.body || {}; const allow = ['name','subcategory','address','pincode','landmark','gstin','fssai','trade_license','description','phone','whatsapp','contact_email'];
  if (b.pincode && !/^\d{6}$/.test(String(b.pincode).trim())) return res.status(400).json({ error:'PIN code must be 6 digits.', field:'pincode' });
  if ('name' in b && !String(b.name||'').trim()) return res.status(400).json({ error:'Business name cannot be empty.', field:'name' });
  const sets=[], vals=[]; for (const k of allow) if (k in b) { sets.push(`${k}=?`); vals.push(String(b[k]||'').trim()||null); }
  if ('special_hours' in b) { sets.push('special_hours=?'); vals.push(JSON.stringify(cleanSpecialHours(b.special_hours))); }
  sets.push("status='pending'","verification_status='pending'","review_note=NULL"); vals.push(id);
  db.prepare(`UPDATE businesses SET ${sets.join(',')} WHERE id=?`).run(...vals);
  res.json({ ok:true });
});

/* ---------------- admin: full CRUD ---------------- */
const WRITABLE = {
  businesses:['owner_id','name','slug','category_id','subcategory','area_id','description','phone','whatsapp','address','rating','review_count','price_level','emoji','color1','color2','cover_url','open_min','close_min','verification_status','status','plan_id','featured','contact_name','contact_email','pincode','landmark','gstin','fssai','trade_license','delivery_mode','delivery_radius_km','association','review_note','special_hours'],
  news:['title','summary','body','category','emoji','color1','color2','area_id','status','published_at'],
  events:['title','description','venue','area_id','emoji','color1','color2','start_date','time_label','organizer','contact'],
  offers:['business_id','title','description','discount_label','color1','color2','start_date','end_date','status'],
  products:['business_id','name','description','price','mrp','emoji','image_url','promo_label','unit','stock_status'],
  services:['business_id','category_id','name','description','starting_price','pricing_type','emoji','rating','available'],
  categories:['slug','name','name_ml','icon','color1','color2','kind','sort','active'],
  local_info:['category','name','description','phone','address','area_id','emergency','hours','emoji'],
  workers:['name','category_id','area_id','skills','experience_years','rate','phone','whatsapp','rating','review_count','available','emoji','color1','color2'],
  drivers:['name','service_type','vehicle_model','vehicle_number','area_id','fare_note','phone','whatsapp','rating','available','emoji'],
  subscription_plans:['name','price','period','tagline','features','sort','popular'],
  users:['name','email','phone','role','avatar_color','area_id'],
  advertisements:['title','image_url','placement','business_id','target_url','start_date','end_date','impressions','clicks','status'],
};
const ENTITIES = Object.keys(WRITABLE);
function slugify(s){ return String(s||'item').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/(^-|-$)/g,'').slice(0,50) + '-' + Math.random().toString(36).slice(2,6); }
function pick(obj, cols){ const o={}; for(const c of cols) if(obj[c]!==undefined) o[c]=obj[c]; return o; }
function applyDefaults(entity, data, isCreate){
  const cat = data.category_id ? db.prepare('SELECT color1,color2,icon FROM categories WHERE id=?').get(data.category_id) : null;
  if(entity==='businesses'){
    if(isCreate){ if(!data.slug) data.slug=slugify(data.name); }
    if(data.color1===undefined && cat) data.color1=cat.color1;
    if(data.color2===undefined && cat) data.color2=cat.color2;
    if(data.emoji===undefined && cat) data.emoji=cat.icon;
    if(isCreate){ data.verification_status??='verified'; data.status??='approved'; data.plan_id??=1; data.rating??=0; data.review_count??=0; data.price_level??=2; data.open_min??=540; data.close_min??=1290; data.featured??=0; }
  }
  if(entity==='news' && isCreate){ data.status??='published'; data.published_at??=new Date().toISOString().slice(0,19).replace('T',' '); data.color1??='#8B5CF6'; data.color2??='#6D28D9'; data.emoji??='📰'; }
  if(entity==='events' && isCreate){ data.color1??='#F43F5E'; data.color2??='#BE123C'; data.emoji??='🎉'; }
  if(entity==='offers' && isCreate){ data.status??='active'; data.color1??='#0EA5A4'; data.color2??='#0B5A55'; data.start_date??=new Date().toISOString().slice(0,10); }
  if(entity==='categories' && isCreate){ if(!data.slug) data.slug=slugify(data.name); data.sort??=(db.prepare('SELECT MAX(sort) m FROM categories').get().m||0)+1; data.active??=1; data.kind??='business'; data.icon??='🏷️'; }
  if(entity==='local_info' && isCreate){ data.emergency??=0; }
  if((entity==='workers'||entity==='drivers') && isCreate){ data.available??=1; data.rating??=4.5; }
  if(entity==='subscription_plans' && Array.isArray(data.features)) data.features=JSON.stringify(data.features);
  if(entity==='users' && isCreate){ data.role??='customer'; data.avatar_color??='#0D9488'; }
  if(entity==='advertisements' && isCreate){ data.status??='active'; data.placement??='home_banner'; data.impressions??=0; data.clicks??=0; }
  return data;
}
function requireEntity(req,res,next){ if(!ENTITIES.includes(req.params.entity)) return next('route'); next(); }

app.get('/api/admin/:entity/:id', adminOnly, requireEntity, (req,res)=>{
  const row = db.prepare(`SELECT * FROM ${req.params.entity} WHERE id=?`).get(req.params.id);
  row ? res.json(row) : res.status(404).json({error:'Not found'});
});
app.post('/api/admin/:entity', adminOnly, requireEntity, (req,res)=>{
  const entity=req.params.entity;
  const data = applyDefaults(entity, pick(req.body||{}, WRITABLE[entity]), true);
  const cols = Object.keys(data); if(!cols.length) return res.status(400).json({error:'No fields'});
  const info = db.prepare(`INSERT INTO ${entity} (${cols.join(',')}) VALUES (${cols.map(()=>'?').join(',')})`).run(...cols.map(c=>data[c])); // positional: named params don't bind on Turso
  res.json({ ok:true, id: info.lastInsertRowid });
});
app.patch('/api/admin/:entity/:id', adminOnly, requireEntity, (req,res)=>{
  const entity=req.params.entity;
  const data = applyDefaults(entity, pick(req.body||{}, WRITABLE[entity]), false);
  const cols = Object.keys(data); if(!cols.length) return res.status(400).json({error:'No fields'});
  db.prepare(`UPDATE ${entity} SET ${cols.map(c=>c+'=?').join(',')} WHERE id=?`).run(...cols.map(c=>data[c]), Number(req.params.id));
  res.json({ ok:true });
});
app.delete('/api/admin/:entity/:id', adminOnly, requireEntity, (req,res)=>{
  const entity=req.params.entity, id=Number(req.params.id);
  if(entity==='businesses'){ for(const t of ['products','services','offers','reviews']) db.prepare(`DELETE FROM ${t} WHERE business_id=?`).run(id); }
  db.prepare(`DELETE FROM ${entity} WHERE id=?`).run(id);
  res.json({ ok:true });
});
// options for form selects (businesses list for offers/products)
app.get('/api/admin/options', adminOnly, (_req,res)=>{
  res.json({
    businesses: db.prepare('SELECT id,name FROM businesses ORDER BY name').all(),
    categories: db.prepare('SELECT id,name,kind FROM categories ORDER BY sort').all(),
    areas: db.prepare('SELECT a.id, a.name, p.name panchayath FROM areas a LEFT JOIN panchayaths p ON p.id=a.panchayath_id ORDER BY a.name').all(),
    plans: db.prepare('SELECT id,name FROM subscription_plans ORDER BY sort').all(),
  });
});

/* ---------------- admin: platform settings ---------------- */
app.get('/api/admin/settings', adminOnly, (_req, res) => {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = {}; rows.forEach(r => out[r.key] = r.value);
  res.json(out);
});
app.put('/api/admin/settings', adminOnly, (req, res) => {
  const body = req.body || {};
  const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const tx = db.transaction((obj) => { for (const [k, v] of Object.entries(obj)) up.run(String(k), v == null ? '' : String(v)); });
  tx(body);
  res.json({ ok: true });
});
// Public (read-only) subset so the customer/partner apps can reflect platform config.
app.get('/api/settings', (_req, res) => {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = {}; rows.forEach(r => out[r.key] = r.value);
  res.json(out);
});

/* ---------------- admin: notifications (broadcast) ---------------- */
app.get('/api/admin/notifications', adminOnly, (_req, res) => {
  const sent = db.prepare(`SELECT title, body, type, COUNT(*) recipients, MAX(created_at) sent_at
    FROM notifications GROUP BY title, body, type ORDER BY sent_at DESC LIMIT 40`).all();
  res.json({ sent, totalUsers: db.prepare('SELECT COUNT(*) c FROM users').get().c });
});
app.post('/api/admin/notifications/broadcast', adminOnly, (req, res) => {
  let { title, body, type, audience, role, area_id } = req.body || {};
  title = (title || '').trim(); body = (body || '').trim();
  if (!title || !body) return res.status(400).json({ error: 'Title and message are required.' });
  type = type || 'announcement';
  let users;
  if (audience === 'role' && role) users = db.prepare('SELECT id FROM users WHERE role=?').all(role);
  else if (audience === 'area' && area_id) users = db.prepare('SELECT id FROM users WHERE area_id=?').all(Number(area_id));
  else users = db.prepare('SELECT id FROM users').all();
  if (!users.length) return res.status(400).json({ error: 'No users match that audience.' });
  const ins = db.prepare("INSERT INTO notifications(user_id,type,title,body,read,created_at) VALUES (?,?,?,?,0,datetime('now'))");
  const tx = db.transaction((list) => { for (const u of list) ins.run(u.id, type, title, body); });
  tx(users);
  res.json({ ok: true, sent: users.length });
});

/* ---------------- admin: locations + live Google import ---------------- */
app.get('/api/admin/areas', adminOnly, (_req, res) => {
  const rows = db.prepare(`SELECT a.id, a.name, a.lat, a.lng, p.name AS panchayath,
      (SELECT COUNT(*) FROM businesses b WHERE b.area_id=a.id) AS business_count
      FROM areas a LEFT JOIN panchayaths p ON p.id=a.panchayath_id ORDER BY p.name, a.name`).all();
  res.json({ areas: rows, googleEnabled: !!googleKey() });
});

const IMPORT_QUERIES = [
  { q: 'restaurants',        cat: 1, sub: 'Restaurant',       emoji: '🍽️', c1: '#0EA5A4', c2: '#0B5A55' },
  { q: 'bakery',            cat: 1, sub: 'Bakery',           emoji: '🧁', c1: '#EC4899', c2: '#BE185D' },
  { q: 'supermarket grocery',cat: 1, sub: 'Grocery',         emoji: '🛒', c1: '#0369A1', c2: '#0EA5A4' },
  { q: 'pharmacy',          cat: 6, sub: 'Pharmacy',         emoji: '💊', c1: '#EC4899', c2: '#BE185D' },
  { q: 'clothing store',    cat: 2, sub: 'Clothing',         emoji: '👗', c1: '#F97362', c2: '#E14B36' },
  { q: 'electronics store', cat: 2, sub: 'Electronics',      emoji: '📱', c1: '#6366F1', c2: '#4338CA' },
  { q: 'beauty salon',      cat: 3, sub: 'Salon',            emoji: '💇', c1: '#EC4899', c2: '#9D174D' },
  { q: 'hardware store',    cat: 2, sub: 'Hardware',         emoji: '🔩', c1: '#64748B', c2: '#334155' },
];
app.post('/api/admin/import-google', adminOnly, async (req, res) => {
  const areaId = Number(req.body?.area_id);
  const area = db.prepare('SELECT * FROM areas WHERE id=?').get(areaId);
  if (!area) return res.status(400).json({ error: 'Unknown area' });
  if (!googleKey())
    return res.json({ ok: false, needsKey: true, message: 'Add a GOOGLE_PLACES_API_KEY environment variable to import live shops from Google.' });

  const insert = db.prepare(`INSERT INTO businesses
    (owner_id,name,slug,category_id,subcategory,area_id,description,phone,whatsapp,address,rating,review_count,price_level,emoji,color1,color2,open_min,close_min,verification_status,status,plan_id,featured)
    VALUES (NULL,?,?,?,?,?,?,?,?,?,?,?,2,?,?,?,540,1290,'verified','approved',1,0)`); // positional (named params don't bind on Turso)
  const exists = db.prepare('SELECT 1 FROM businesses WHERE lower(name)=lower(?) AND area_id=?');
  let imported = 0, skipped = 0, errors = 0;

  for (const spec of IMPORT_QUERIES) {
    try {
      const r = await fetch('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': googleKey(),
          'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.rating,places.userRatingCount,places.internationalPhoneNumber,places.primaryTypeDisplayName',
        },
        body: JSON.stringify({ textQuery: `${spec.q} in ${area.name}, Kozhikode, Kerala`, maxResultCount: 6, regionCode: 'IN' }),
      });
      if (!r.ok) { errors++; continue; }
      const data = await r.json();
      for (const pl of (data.places || [])) {
        const name = pl.displayName?.text;
        if (!name) continue;
        if (exists.get(name, areaId)) { skipped++; continue; }
        const phone = (pl.internationalPhoneNumber || '').replace(/\s/g, '') || '';
        insert.run(name, slugify(name), spec.cat, pl.primaryTypeDisplayName?.text || spec.sub, areaId,
          `${pl.primaryTypeDisplayName?.text || spec.sub} in ${area.name}. Imported from Google.`,
          phone, phone, pl.formattedAddress || area.name, pl.rating || 4.2, pl.userRatingCount || 0, spec.emoji, spec.c1, spec.c2);
        imported++;
      }
    } catch (e) { errors++; }
  }
  res.json({ ok: true, imported, skipped, errors, area: area.name });
});

/* ---------------- subdomain → app surface ----------------
   partner.locallink.shop → Partner app, admin.locallink.shop → Admin panel.
   The root domain keeps serving the Customer app. */
app.use((req, res, next) => {
  const host = (req.hostname || '').toLowerCase();
  const sub = host.startsWith('partner.') ? 'partner' : host.startsWith('admin.') ? 'admin' : null;
  if (sub && req.method === 'GET' && (req.path === '/' || req.path === '/apps')) {
    return res.redirect(302, '/' + sub);
  }
  next();
});

/* ---------------- static SPA ---------------- */
app.use(express.static(path.join(__dirname, 'public')));

// Per-surface PWA config so each app (Customer / Partner / Admin) installs to the
// home screen as its own separate app with its own icon, name and start URL.
const SURFACE = {
  partner: { manifest: '/manifest-partner.webmanifest', icon: '/icon-partner-192.png',
    title: 'Local Link Partner', appleTitle: 'LL Partner', theme: '#B45309' },
  admin:   { manifest: '/manifest-admin.webmanifest', icon: '/icon-admin-192.png',
    title: 'Local Link Admin', appleTitle: 'LL Admin', theme: '#0F172A' },
};
let INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
function renderIndexFor(reqPath) {
  const key = reqPath.startsWith('/admin') ? 'admin' : reqPath.startsWith('/partner') ? 'partner' : null;
  if (!key) return INDEX_HTML; // customer + launcher use the default (customer) manifest
  const s = SURFACE[key];
  return INDEX_HTML
    .replace('href="/manifest.webmanifest"', `href="${s.manifest}"`)
    .replace('href="/icon-192.png"', `href="${s.icon}"`)
    .replace(/<title>[^<]*<\/title>/, `<title>${s.title}</title>`)
    .replace('content="Local Link"', `content="${s.appleTitle}"`)
    .replace('content="#0D9488"', `content="${s.theme}"`);
}
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
  if (process.env.VERCEL) res.set({ 'Cache-Control': 'public, max-age=0, must-revalidate', 'Vercel-CDN-Cache-Control': 'public, s-maxage=3600' }); // same page for everyone; a new deploy clears it
  res.type('html').send(renderIndexFor(req.path));
});

const PORT = process.env.PORT || 3000;
// a new instance connects and loads its data straight away, not when the first person is already waiting
if (process.env.VERCEL) warmStore();
// On Vercel the app runs as a serverless function, so it is exported instead of listening.
if (!process.env.VERCEL) app.listen(PORT, () => console.log(`🌿 Local Link running on http://localhost:${PORT}`));

export default app;
