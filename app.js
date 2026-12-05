'use strict';
/* =====================================================================
   Vélocards : front-end (JS pur, aucun outil de build)
   Toute la logique sensible (boosters, achats, points, récompenses,
   cadeaux, boutique, badges, validation des courses) est dans les
   fonctions SQL et les Edge Functions de Supabase. Ici on ne fait
   qu'afficher.
   ===================================================================== */

const sb = window.supabase.createClient(CONFIG.SUPABASE_URL, CONFIG.SUPABASE_ANON_KEY);

/* ---------- Constantes d'affichage (à garder alignées avec le SQL) ---------- */
/* La rarete ne change plus les points d'une course : « value » sert au marche et au recyclage */
const RARITY = {
  common:    { label: 'Commune',           value: 20 },
  rare:      { label: 'Rare',              value: 60 },
  ultra:     { label: 'Ultra rare',        value: 200 },
  legendary: { label: 'Légendaire',        value: 600 },
  mythic:    { label: 'Mythique',          value: 1500 },
  gold:      { label: 'Gold',              value: 800 },
};
const RARITY_ORDER = ['common', 'rare', 'ultra', 'legendary', 'mythic', 'gold'];
const RARITY_COLOR = { common: '#9AA6B6', rare: '#5B9BFF', ultra: '#A56BFF', legendary: '#FFB020', mythic: '#E0A458', holographic: '#38E1FF', gold: '#FFD34D' };
const RECYCLE_RATE = 0.12;
/* Types de cartes : « land » = collée en horizontal dans le classeur, « span » = nombre de colonnes occupées */
const CARD_KINDS = {
  rider:      { label: 'Coureur',          icon: '🚴', land: false, span: 1 },
  bike:       { label: 'Vélo',             icon: '🚲', land: true,  span: 2 },
  bottle:     { label: 'Bidon',            icon: '🥤', land: false, span: 1 },
  team_photo: { label: 'Photo d\'équipe',  icon: '👥', land: true,  span: 3 },
};
const kindOf = r => (r && CARD_KINDS[r.kind] ? r.kind : 'rider');
/* Seuls les coureurs actifs (ni matériel, ni photo, ni Gold) s'alignent en course */
const isPlayable = r => kindOf(r) === 'rider' && r?.rarity !== 'gold';

/* Barème des courses d'un jour : points de base selon la place réelle (1er au 30e), 0 au-delà */
const POSITION_POINTS = [
  350, 270, 220, 150, 120, 100, 85, 72, 62, 54,
  48, 43, 39, 35, 32, 29, 26, 24, 22, 20,
  18, 16, 14, 12, 10, 8, 6, 4, 3, 2,
];
const MAX_POSITION = POSITION_POINTS.length; // 30
const CAPTAIN_MULT = 2;   // multiplicateur du capitaine...
const CAPTAIN_TOP = 10;   // ...uniquement s'il termine dans le Top 10 réel
const MYTHIC_BONUS = 40;  // bonus fixe des cartes mythiques (coureurs retraités)
const TEAM_SIZE = 8;

/* Prestige des courses : coefficient applique a tous les points.
   A garder aligne avec race_multiplier() dans migration_coefficients.sql. */
const TIERS = {
  1: { label: 'Tier 1', long: 'Grands Tours, Mondiaux & Monuments', mult: 2 },
  2: { label: 'Tier 2', long: 'WorldTour, Europe & Nationaux', mult: 1.8 },
  3: { label: 'Tier 3', long: 'UCI ProSeries (.Pro)', mult: 1.4 },
  4: { label: 'Tier 4', long: 'Courses continentales (.1 / .2)', mult: 1 },
};
const tierOf = r => (TIERS[r?.tier_level] ? r.tier_level : 4);
/* Coefficient d'une course : fige a la validation (course_mult) pour les courses terminees, sinon celui du niveau */
const courseMult = r => {
  const f = Number(r?.course_mult);
  return Number.isFinite(f) && f > 0 ? f : TIERS[tierOf(r)].mult;
};
const fmtMult = m => `×${String(m).replace('.', ',')}`;
function tierBadge(r, { long = false } = {}) {
  const t = tierOf(r), m = courseMult(r);
  return `<span class="tier t${t}" title="${esc(TIERS[t].long)} : points ${fmtMult(m)}">${t === 1 ? '★ ' : ''}${TIERS[t].label}${long ? ' · ' + esc(TIERS[t].long) : ''} · ${fmtMult(m)}</span>`;
}
 
/* Niveau de prestige deduit du nom et de la categorie (import des courses).
   Meme logique que le reclassement de migration_coefficients.sql. */
function guessTier(name, category) {
  const n = String(name ?? ''), c = String(category ?? ''), both = n + ' ' + c;
  if (/(tour de france|giro d.italia|vuelta a espa|vuelta ciclista a espa|^la vuelta|paris-roubaix|tour des flandres|ronde van vlaanderen|milano-sanremo|milan-san remo|li[eè]ge-bastogne|il lombardia|giro di lombardia|tour de lombardie|championnats? du monde|world championships?)/i.test(n)) return 1;
  if (/(world ?tour|uwt)/i.test(c) || /(^|[^a-z])(wt|cn)([^a-z]|$)/i.test(c)
    || /(championnats? d.europe|european championships?|championnats? nationaux|championnat national|national championships?)/i.test(both)) return 2;
  if (/(\.pro|pro ?series)/i.test(c)) return 3;
  return 4;
}

/* Arrondi à l'entier inférieur, insensible aux petites erreurs de virgule flottante */
const flo = x => Math.floor(x + 1e-9);

/* Points de base d'une place (0 si hors du Top 30 ou place inconnue) */
function basePoints(pos) {
  return Number.isInteger(pos) && pos >= 1 && pos <= MAX_POSITION ? POSITION_POINTS[pos - 1] : 0;
}

/* Points d'une carte : base x capitaine (x2 si Top 10) x coefficient de la course.
   La rarete n'intervient pas. Carte mythique : bonus fixe x coefficient de la course.
   Doit rester identique a la fonction SQL validate_race. */
function cardPoints(rarity, pos, isCaptain = false, course = 1) {
  if (rarity === 'mythic') return flo(MYTHIC_BONUS * course);
  const base = basePoints(pos);
  const cap = isCaptain && Number.isInteger(pos) && pos >= 1 && pos <= CAPTAIN_TOP ? CAPTAIN_MULT : 1;
  return flo(base * cap * course);
}
 
/* Calculateur du score d'une equipe a partir des resultats reels.
   - riders    : tableau de { id, rarity } (les coureurs alignes)
   - captainId : id du coureur capitaine (ou null)
   - results   : tableau de { pos, rider_id } (classement reel enregistre en base)
   - course    : coefficient de la course
   Renvoie { cards: [{ rider_id, pos, base, isCaptain, captainApplied, course, points }], total } */
function computeTeamScore(riders, captainId, results, course = 1) {
  const posByRider = new Map(results.map(r => [r.rider_id, r.pos]));
  const cards = riders.map(r => {
    const pos = posByRider.has(r.id) ? posByRider.get(r.id) : null;
    const isCaptain = r.id === captainId;
    const mythic = r.rarity === 'mythic';
    const captainApplied = isCaptain && !mythic && pos !== null && pos >= 1 && pos <= CAPTAIN_TOP;
    return {
      rider_id: r.id,
      pos,
      mythic,
      base: mythic ? MYTHIC_BONUS : basePoints(pos),
      isCaptain,
      captainApplied,
      course,
      points: cardPoints(r.rarity, pos, isCaptain, course),
    };
  });
  return { cards, total: cards.reduce((s, c) => s + c.points, 0) };
}

/* ---------- Booster unique de 8 cartes ----------
   À garder identique à _draw_cards() dans migration_booster_unique.sql */
const BOOSTER_CARDS = 8;
const BOOSTER_PRICE = 800;
const BOOSTER_NAME = 'Booster Vélocards';
const BOOSTER_CFG = {
  hit: { gold: 100 / 400, mythic: 100 / 150, legendary: 100 / 50 },   // 1 booster sur 400 / 150 / 50   // % de chance PAR BOOSTER d'avoir une carte « éclat » de cette rareté
  ultraNoHit: { 2: 72, 3: 28 },                    // sans éclat : % de boosters avec 2 ou 3 ultra rares
  ultraHit: { 1: 45, 2: 40, 3: 15 },               // avec un éclat : % de boosters avec 1, 2 ou 3 ultra rares
  commonShare: 70,                                 // % de communes dans le bloc commune / rare (le reste = rares)
};
/* Les trois clés existent pour les boosters déjà en stock : ils sont tous identiques */
const BOOSTERS = {
  bronze: { name: BOOSTER_NAME, price: BOOSTER_PRICE },
  silver: { name: BOOSTER_NAME, price: BOOSTER_PRICE },
  gold:   { name: BOOSTER_NAME, price: BOOSTER_PRICE },
};
BOOSTERS.gold.odds = '8 cartes : 4 à 6 communes ou rares, 1 à 3 ultra rares, et une petite chance d\'une légendaire, d\'une mythique ou d\'une Gold.';
const SPECIALTIES = ['sprinteur', 'grimpeur', 'rouleur', 'puncheur', 'classiques', 'complet', 'vintage'];
/* Libelles des profils de coureurs (filtre de la composition d'equipe) */
const SPECIALTY_LABEL = {
  sprinteur: 'Sprinteur', grimpeur: 'Grimpeur', rouleur: 'Rouleur', puncheur: 'Puncheur',
  classiques: 'Classiques', complet: 'Polyvalent / Véloce', vintage: 'Vintage',
};

/* Compétences des coureurs (jauges de type ProCyclingStats).
   STAT_MAX = note qui remplit entièrement la barre (au-delà, la barre reste pleine). */
const STAT_MAX = 1000;
const STAT_DEFS = [
  { key: 'oneday',  label: 'Un jour',  color: '#8ec63f' },
  { key: 'gc',      label: 'GC',       color: '#ed1c24' },
  { key: 'tt',      label: 'TT',       color: '#49b2e8' },
  { key: 'sprint',  label: 'Sprint',   color: '#f8a13f' },
  { key: 'climber', label: 'Grimpeur', color: '#92278f' },
  { key: 'hills',   label: 'Collines', color: '#f05a92' },
];

/* Récompenses quotidiennes : dimanche (0) à vendredi (5) = Bronze, samedi (6) = Argent.
   Doit rester identique à la fonction SQL claim_daily. */
const WEEKDAYS = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
const WEEKDAYS_LONG = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];
const dailyType = () => 'gold';   // tous les boosters sont identiques

/* Classeur et badges (à garder alignés avec migration_badges.sql) */
const TEAM_MIN = 2;                              // une équipe compte pour un badge à partir de 2 coureurs au catalogue
const NO_TEAM = '_sans-equipe';                  // clé de la page « sans équipe » du classeur
const NO_TEAM_LABEL = 'Légendes et coureurs sans équipe';
const BADGE_TYPES = {
  cards_total:     'Nombre de cartes possédées',
  riders_distinct: 'Nombre de coureurs différents',
  nation:          'Coureurs d\'une même nation',
  rarity:          'Coureurs d\'une même rareté',
  team_complete:   'Équipe complète',
};

/* Badges UCI (Leader du mois, Champion de l'année) : table uci_badges, migration_uci_badges.sql */
const UCI_TYPES = {
  monthly_uci_leader:  { label: 'Leader UCI du mois',        emoji: '👑', bg: 'linear-gradient(135deg,#FFD100,#FFF1A8)' },
  annual_uci_champion: { label: 'Champion UCI de l\'année', emoji: '🏆', bg: 'linear-gradient(135deg,#ED1C24,#FFD100 28%,#1C8C52 52%,#49B2E8 76%,#92278F)' },
};
const MONTHS_FR = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];

/* ---------- Petits outils ---------- */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COIN_SRC = 'img/coin.png';   // ton icône de monnaie (PNG ou SVG transparent, environ 64 x 64 px)
const coin = n => `${Number(n).toLocaleString('fr-FR')}<img class="coin-ico" src="${COIN_SRC}" alt="pièces" onerror="this.replaceWith(document.createTextNode(' 🪙'))">`;
const fmtDate = d => new Date(d).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
const flag = cc => (cc && cc.length === 2)
  ? String.fromCodePoint(...[...cc.toUpperCase()].map(c => 127397 + c.charCodeAt(0))) : '🏁';
/* Nom du pays en français à partir du code à 2 lettres (le code lui-même si indisponible) */
const regionNames = (() => { try { return new Intl.DisplayNames(['fr'], { type: 'region' }); } catch (e) { return null; } })();
const countryName = cc => {
  if (!cc) return '';
  try { return regionNames?.of(cc.toUpperCase()) || cc; } catch (e) { return cc; }
};
const cap1 = s => String(s ?? '').charAt(0).toUpperCase() + String(s ?? '').slice(1);
const slug = n => n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const IMG_EXTS = ['jpg', 'png', 'webp'];
/* Photo d'un coureur : image_url si renseignée, sinon img/riders/<nom-du-coureur>.jpg (puis .png, puis .webp) */
window.imgFallback = img => {
  if (img.dataset.vfb) {                      // image de collection absente : photo normale + effet de secours
    img.closest('.card')?.classList.add('v-fallback');
    img.src = img.dataset.vfb;
    delete img.dataset.vfb;
    return;
  }
  const i = +img.dataset.i + 1;
  if (!img.dataset.url && i < IMG_EXTS.length) { img.dataset.i = i; img.src = `img/${img.dataset.dir || 'riders'}/${img.dataset.slug}.${IMG_EXTS[i]}`; }
  else img.remove();
};
function riderImg(r, lazy = true) {
  const s = slug(r.name);
  const v = r.variant && r.variant !== 'standard' ? r.variant : '';
  const dir = kindOf(r) === 'rider' ? 'riders' : `cards/${kindOf(r)}`;
  const base = r.image_url || `img/${dir}/${s}.${IMG_EXTS[0]}`;
  const src = v ? (state.variantImg.get(`${v}:${r.id}`) || `img/variants/${v}/${s}.jpg`) : base;
  return `<img src="${esc(src)}" alt="" ${lazy ? 'loading="lazy"' : ''} data-slug="${s}" data-dir="${dir}" data-i="0" ${r.image_url ? 'data-url="1"' : ''} ${v ? `data-vfb="${esc(base)}"` : ''} onerror="imgFallback(this)">`;
}
const initials = n => { const w = n.trim().split(/\s+/); return (w[0][0] + (w.length > 1 ? w[w.length - 1][0] : '')).toUpperCase(); };
const rarityIdx = r => RARITY_ORDER.indexOf(r);
const ordinal = n => (n === 1 ? '1<sup>er</sup>' : `${n}<sup>e</sup>`);
const fmtClock = s => {
  s = Math.max(0, Math.floor(s));
  const p = n => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
};
/* Compte à rebours avec jours : « 2 j 03:12:45 » */
const fmtCountdown = s => {
  s = Math.max(0, Math.floor(s));
  const d = Math.floor(s / 86400), p = n => String(n).padStart(2, '0');
  return `${d > 0 ? d + ' j ' : ''}${p(Math.floor((s % 86400) / 3600))}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}`;
};
/* Date ISO vers la valeur d'un champ datetime-local (heure locale) */
const toLocalInput = iso => {
  const d = new Date(iso), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const fmtPct = n => `${(Math.round(n * 10) / 10).toLocaleString('fr-FR')} %`;
/* Pourcentage avec jusqu'à 2 décimales (0,61 % et 0,12 % restent lisibles) */
const fmtPct2 = n => `${(Math.round(n * 100) / 100).toLocaleString('fr-FR')} %`;
/* Clé de comparaison de noms : sans accents, sans majuscules, espaces simplifiés */
const nameKey = n => String(n ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
/* Clé de rapprochement des noms de coureurs (résultats de course) : sans accents, sans ponctuation,
   mots triés. « POGAČAR Tadej » et « Tadej Pogačar » donnent la même clé.
   Doit rester identique à matchKey() dans la fonction process-race-scores. */
const matchKey = n => String(n ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/ø/gi, 'o').replace(/ł/gi, 'l').replace(/đ/gi, 'd').replace(/æ/gi, 'ae').replace(/ß/g, 'ss')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  .split(' ').filter(Boolean).sort().join(' ');
const state = { uid: null, user: null, profile: null, unread: 0, dailyAvailable: false };
/* ---------- Variantes de cartes (Givré...) : tables card_variants et variant_cards ---------- */
state.variants = new Map();      // clé -> { key, label, icon, color, description, is_active }
state.variantImg = new Map();    // "variante:id coureur" -> image dédiée ('' = aucune)
async function loadVariants() {
  try {
    const [vs, cs] = await Promise.all([
      q(sb.from('card_variants').select('key,label,icon,color,description,is_active').order('created_at')),
      fetchAll(() => sb.from('variant_cards').select('variant,rider_id,image_url').order('variant').order('rider_id')),
    ]);
    state.variants = new Map(vs.map(v => [v.key, v]));
    state.variantImg = new Map(cs.map(c => [`${c.variant}:${c.rider_id}`, c.image_url || '']));
  } catch (e) {                  // silencieux si migration_variants.sql n'est pas exécuté
    state.variants = new Map();
    state.variantImg = new Map();
  }
}
/* Définition d'affichage de la variante d'une carte (null si carte standard) */
const variantOf = c => (c && c.variant && c.variant !== 'standard'
  ? (state.variants.get(c.variant) || { key: c.variant, label: c.variant, icon: '✨', color: '#7CD4FF' }) : null);
/* Coureur « tel que possédé » : la carte d'un joueur avec sa variante (c = ligne user_cards avec riders) */
const cardRider = c => (c.variant && c.variant !== 'standard' ? { ...c.riders, variant: c.variant } : c.riders);
let app; // conteneur <main>

/* ---------- Photos de profil (bucket Supabase « avatars », table user_avatars) ---------- */
state.avatars = new Map();   // id joueur -> URL de la photo ('' = aucune photo)
const avatarSrc = (uid, ts) => `${sb.storage.from('avatars').getPublicUrl(`${uid}/avatar.jpg`).data.publicUrl}?v=${encodeURIComponent(ts)}`;

async function loadAvatars(ids) {
  const uniq = [...new Set((ids || []).filter(Boolean))];
  if (!uniq.length) return;
  try {
    for (let i = 0; i < uniq.length; i += 80) {
      const part = uniq.slice(i, i + 80);
      const rows = await q(sb.from('user_avatars').select('user_id,updated_at').in('user_id', part));
      const got = new Set(rows.map(r => r.user_id));
      rows.forEach(r => state.avatars.set(r.user_id, avatarSrc(r.user_id, r.updated_at)));
      part.forEach(id => { if (!got.has(id)) state.avatars.set(id, ''); });
    }
  } catch (e) { /* migration_profil_album.sql pas encore exécuté : on continue sans photos */ }
}

/* Rond de photo (ou initiale du pseudo). size : '', 'xs' ou 'xl' */
const avatarHTML = (uid, name, size = '') => {
  const url = state.avatars.get(uid);
  const ini = esc((name || '?').trim().charAt(0).toUpperCase());
  return `<span class="avatar ${size}" data-av="${esc(uid)}">${url ? `<img src="${esc(url)}" alt="" data-i="${ini}" onerror="this.parentNode.textContent=this.dataset.i">` : `<b>${ini}</b>`}</span>`;
};

/* Remplace tous les ronds de photo du joueur connecté (en-tête, profil) */
function refreshAvatarsUI() {
  $$(`[data-av="${state.uid}"]`).forEach(el => {
    const size = el.classList.contains('xl') ? 'xl' : el.classList.contains('xs') ? 'xs' : '';
    el.outerHTML = avatarHTML(state.uid, state.profile.username, size);
  });
}

/* Photo recadrée en carré 256 x 256 (JPEG léger) */
async function squareAvatarBlob(file, size = 256) {
  let src;
  try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch (e) {
    src = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im); im.onerror = () => rej(new Error('Image illisible'));
      im.src = URL.createObjectURL(file);
    });
  }
  const w = src.width || src.naturalWidth, h = src.height || src.naturalHeight, s = Math.min(w, h);
  const c = document.createElement('canvas');
  c.width = c.height = size;
  c.getContext('2d').drawImage(src, (w - s) / 2, (h - s) / 2, s, s, 0, 0, size, size);
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('Image illisible'))), 'image/jpeg', 0.88));
}

async function changeAvatar(file) {
  if (!file) return false;
  if (!/^image\//.test(file.type)) { toast('Choisis une image (JPG, PNG ou WebP).', 'error'); return false; }
  if (file.size > 15 * 1024 * 1024) { toast('Image trop lourde (15 Mo maximum).', 'error'); return false; }
  try {
    const blob = await squareAvatarBlob(file);
    const up = await sb.storage.from('avatars').upload(`${state.uid}/avatar.jpg`, blob, { upsert: true, contentType: 'image/jpeg', cacheControl: '3600' });
    if (up.error) throw up.error;
    const ts = new Date().toISOString();
    const { error } = await sb.from('user_avatars').upsert({ user_id: state.uid, updated_at: ts });
    if (error) throw error;
    state.avatars.set(state.uid, avatarSrc(state.uid, ts));
    refreshAvatarsUI();
    toast('Photo de profil mise à jour !', 'ok');
    return true;
  } catch (e) {
    toast(e.message || 'Envoi impossible.', 'error');
    return false;
  }
}

async function removeAvatar() {
  try {
    await sb.storage.from('avatars').remove([`${state.uid}/avatar.jpg`]);
    const { error } = await sb.from('user_avatars').delete().eq('user_id', state.uid);
    if (error) throw error;
    state.avatars.set(state.uid, '');
    refreshAvatarsUI();
    toast('Photo retirée.', 'ok');
    return true;
  } catch (e) {
    toast(e.message || 'Suppression impossible.', 'error');
    return false;
  }
}
/* ---------- Identité visuelle : logo, icônes, police ---------- */
const SITE_NAME = 'Vélocards';
const LOGO_SRC = 'img/logo.png';     // ton logo (PNG ou SVG transparent, de préférence clair sur fond noir)
const ICON_EXT = 'svg';              // format de tes icônes dans img/icons/ : 'svg' ou 'png'

/* Police du nouveau design */
(() => {
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.href = 'https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap';
  document.head.append(l);
})();

/* Logo : image si elle existe, sinon le nom du site en texte */
function logoHTML(cls = '') {
  return `<span class="logo ${cls}"><img src="${LOGO_SRC}" alt="${esc(SITE_NAME)}" onerror="this.hidden=true;this.nextElementSibling.hidden=false"><span class="logo-text" hidden>${esc(SITE_NAME)}</span></span>`;
}

/* Icône du menu : retirée automatiquement si le fichier n'existe pas */
const navIcon = k => `<img class="ico" src="img/icons/${k}.${ICON_EXT}" alt="" onerror="this.remove()">`;

/* Pastille d'icône devant le titre de la page (seulement si l'icône existe) */
function decorateTitle(key) {
  const h = $('#app h1');
  if (!h || h.querySelector('.h-ico')) return;
  const im = new Image();
  im.alt = '';
  im.onload = () => {
    if (!h.isConnected || h.querySelector('.h-ico')) return;
    const box = document.createElement('span');
    box.className = 'h-ico';
    box.append(im);
    h.prepend(box);
  };
  im.src = `img/icons/${key}.${ICON_EXT}`;
}

async function q(promise) {
  const { data, error } = await promise;
  if (error) throw error;
  return data;
}

/* Charge toutes les lignes d'une requête par paquets de 1000 (limite de l'API Supabase).
   make() doit renvoyer une requête neuve, avec un tri stable. */
async function fetchAll(make) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const rows = await q(make().range(from, from + 999));
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 3800);
}

function openModal(html, { wide = false } = {}) {
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div>`;
  document.body.append(ov);
  const close = () => ov.remove();
  ov.addEventListener('mousedown', e => { if (e.target === ov) close(); });
  return { el: ov, box: $('.modal', ov), close };
}

function confirmBox(text, ok = 'Confirmer') {
  return new Promise(res => {
    const m = openModal(`<h3>${esc(text)}</h3><div class="row"><button class="btn" data-x>Annuler</button><button class="btn primary" data-ok>${esc(ok)}</button></div>`);
    $('[data-x]', m.box).onclick = () => { m.close(); res(false); };
    $('[data-ok]', m.box).onclick = () => { m.close(); res(true); };
  });
}

function askNumber({ title, text = '', value = 1, min = 1, ok = 'Valider' }) {
  return new Promise(res => {
    const m = openModal(`<h3>${esc(title)}</h3><p class="muted">${text}</p>
      <label>Montant en pièces<input type="number" id="num" min="${min}" value="${value}" inputmode="numeric"></label>
      <div class="row"><button class="btn" data-x>Annuler</button><button class="btn primary" data-ok>${esc(ok)}</button></div>`);
    const input = $('#num', m.box); input.focus(); input.select();
    $('[data-x]', m.box).onclick = () => { m.close(); res(null); };
    $('[data-ok]', m.box).onclick = () => { const v = parseInt(input.value, 10); m.close(); res(Number.isFinite(v) ? v : null); };
  });
}

/* Appel RPC avec message d'erreur lisible */
async function rpc(name, args) {
  const { data, error } = await sb.rpc(name, args);
  if (error) { toast(error.message, 'error'); return { ok: false }; }
  return { ok: true, data };
}

/* Appel d'une Edge Function Supabase.
   Renvoie { ok: true, data } si la fonction a répondu { ok: true },
   { ok: false, error } si elle a refusé (message lisible),
   { ok: false, unreachable: true, error } si elle est injoignable (non déployée, panne...). */
async function callFn(name, body) {
  try {
    const { data, error } = await sb.functions.invoke(name, { body });
    if (error) {
      return { ok: false, unreachable: true, error: `La fonction « ${name} » est injoignable. Vérifie qu'elle est bien déployée dans Supabase (Edge Functions).` };
    }
    if (!data || data.ok !== true) return { ok: false, error: data?.error || 'Réponse vide de la fonction.' };
    return { ok: true, data };
  } catch (e) {
    return { ok: false, unreachable: true, error: e?.message || String(e) };
  }
}

/* ---------- Jauges de compétences (composant réutilisable) ----------
   RiderStatsBars(rider, { compact })
   - rider   : objet avec oneday, gc, tt, sprint, climber, hills
   - compact : true = barres fines sans libellés (pour les cartes)
   Renvoie '' si le coureur n'a aucune note (toutes à 0). */
function RiderStatsBars(r, { compact = false } = {}) {
  const vals = STAT_DEFS.map(s => ({ ...s, v: Math.max(0, Number(r?.[s.key]) || 0) }));
  if (!vals.some(s => s.v > 0)) return '';
  return `<div class="rsb ${compact ? 'compact' : ''}">${vals.map(s => `<div class="rsb-row" title="${esc(s.label)} : ${s.v}">
    <span class="rsb-l">${esc(s.label)}</span>
    <span class="rsb-t"><span class="rsb-f" style="width:${Math.min(100, (s.v / STAT_MAX) * 100).toFixed(1)}%;background:${s.color}"></span></span>
    <span class="rsb-v">${s.v}</span></div>`).join('')}</div>`;
}

/* ---------- Composant carte ----------
   Options : cls (classes CSS), attrs (attributs HTML), count (×N), noStats (sans jauges), badge (ex. « ✓ Possédée ») */
/* true = les cartes n'affichent que l'image (aucun texte). Mettre false pour réafficher nom, profil et jauges. */
const CARD_ART_ONLY = true;
/* ---------- Rebord des cartes ---------- */
const CARD_RIM = true;     // false = aucun rebord. L'épaisseur se règle dans le CSS (--rim)
/* Contour de la carte, en % : à garder identique à --card-clip et --card-clip-land du CSS */
const CARD_POLY = '1.6,0 97.6,0 100,2 100,87.5 80.5,100 1.6,100 0,98.8 0,1.4';
const CARD_POLY_LAND = '1.2,0 98.2,0 100,3 100,80 88.5,100 1.2,100 0,97 0,3';
const rimSVG = land => {
  if (!CARD_RIM) return '';
  const p = land ? CARD_POLY_LAND : CARD_POLY;
  return `<svg class="fa-rim" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <polygon class="rim-a" points="${p}"/><polygon class="rim-b" points="${p}"/>
    <polygon class="rim-c" points="${p}" transform="translate(1.25 1.25) scale(.975)"/></svg>`;
};
/* Dégradé de lumière partagé par tous les rebords */
document.body.insertAdjacentHTML('beforeend', `<svg width="0" height="0" style="position:absolute" aria-hidden="true"><defs>
  <linearGradient id="rimShine" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#fff" stop-opacity=".95"/><stop offset=".35" stop-color="#fff" stop-opacity=".05"/>
    <stop offset=".62" stop-color="#000" stop-opacity=".45"/><stop offset="1" stop-color="#fff" stop-opacity=".55"/>
  </linearGradient></defs></svg>`);
function cardHTML(r, o = {}) {
  if (typeof isCoach === 'function' && isCoach(r)) return coachCardHTML(r, o);
  const v = variantOf(r), k = kindOf(r), kd = CARD_KINDS[k];
  const cls = ['card fa', CARD_ART_ONLY ? 'art-only' : '', v ? 'has-variant' : '',
    k !== 'rider' ? 'is-material kind-' + k : '', kd.land ? 'land' : '', 'r-' + r.rarity, o.cls || ''].filter(Boolean).join(' ');
  return `<div class="${cls}" ${v ? `data-variant="${esc(v.key)}" style="--vc:${esc(v.color)}"` : ''} title="${esc(r.name)}${v ? ' · ' + esc(v.label) : ''}" ${o.attrs || ''}>
    <div class="fa-art"><span class="mono">${k === 'rider' ? esc(initials(r.name)) : kd.icon}</span>${riderImg(r)}</div>
    <span class="fa-foil" aria-hidden="true"></span>
    <span class="fa-sheen" aria-hidden="true"></span>
    <span class="fa-glare" aria-hidden="true"></span>
    ${rimSVG(kd.land)}
    ${v ? `<span class="v-fx" aria-hidden="true"></span><span class="v-tag">${esc(v.icon)} ${esc(v.label)}</span>` : ''}
    <span class="bib">${String(r.id).padStart(3, '0')}</span>
    <span class="flag">${flag(r.country)}</span>
    ${o.badge ? `<span class="own">${esc(o.badge)}</span>` : ''}
    ${o.count > 1 ? `<span class="count">×${o.count}</span>` : ''}
    <div class="fa-info">
      <span class="fa-rar">${RARITY[r.rarity].label}</span>
      <strong class="nm">${esc(r.name)}</strong>
      <span class="sp">${k === 'rider' ? esc(r.specialty) : esc(kd.label)}${r.team ? ' · ' + esc(r.team) : ''}</span>
      ${o.noStats || k !== 'rider' ? '' : RiderStatsBars(r, { compact: true })}
    </div>
  </div>`;
}

/* Effet « carte brillante » : la lumière et l'inclinaison suivent le pointeur */
document.addEventListener('pointermove', e => {
  const c0 = e.target.closest ? e.target.closest('.card.fa, .card.coach') : null;
  const c = c0 && !c0.closest('.v3d') ? c0 : null;
  if (!c) return;
  const b = c.getBoundingClientRect();
  if (!b.width) return;
  const x = (e.clientX - b.left) / b.width, y = (e.clientY - b.top) / b.height;
  c.style.setProperty('--mx', (x * 100).toFixed(1) + '%');
  c.style.setProperty('--my', (y * 100).toFixed(1) + '%');
  c.style.setProperty('--rx', ((0.5 - y) * 12).toFixed(2) + 'deg');
  c.style.setProperty('--ry', ((x - 0.5) * 14).toFixed(2) + 'deg');
}, { passive: true });
document.addEventListener('pointerout', e => {
  const c = e.target.closest ? e.target.closest('.card.fa') : null;
  if (c && !c.contains(e.relatedTarget)) ['--rx', '--ry'].forEach(p => c.style.removeProperty(p));
});

/* Fenêtre de détail d'un coureur : carte + jauges complètes.
   count = nombre d'exemplaires possédés ; owned = false pour signaler une carte non possédée. */
/* ---------- Visionneuse 3D : la carte pivote, avec épaisseur et reflets ---------- */
const CARD_THICK = 14;     // épaisseur de la carte 3D, en pixels (essaie 10 à 22)

function card3DHTML(r) {
  const v = variantOf(r), kd = CARD_KINDS[kindOf(r)], T = CARD_THICK;
  const edge = Array.from({ length: T - 1 }, (_, i) => `<i class="v3d-edge" style="--z:${T / 2 - 1 - i}px"></i>`).join('');
  return `<div class="v3d ${kd.land ? 'land' : ''}" data-rar="${esc(r.rarity)}" ${v ? `style="--edge:${esc(v.color)}"` : ''}>
      <div class="v3d-in" style="--half:${T / 2}px">
        ${edge}
        <div class="v3d-back" style="--zb:${-T / 2}px"><span class="cback-fb">${rimSVG(kd.land)}<b>VC</b></span><img src="img/card-back${kd.land ? '-land' : ''}.png" alt="" onload="this.parentElement.classList.add('has-img')" onerror="if(!this.dataset.f){this.dataset.f=1;this.src='img/card-back.png'}else this.remove()"></div>
        <div class="v3d-front">${cardHTML(r, { noStats: true })}</div>
      </div>
      <span class="v3d-shadow"></span>
    </div>
    <p class="v3d-tip">Glisse sur la carte pour la faire tourner : tu peux voir sa tranche et son dos</p>
    <p style="text-align:center;margin:.4rem 0 0"><button class="btn small" type="button" data-gyro hidden>📱 Activer le gyroscope</button></p>`;
}

function bindViewer3D(root) {
  const v = $('.v3d', root);
  if (!v) return;
  const inner = $('.v3d-in', v), face = $('.v3d-front .card', inner);
  const MAX_X = 32, HOVER_Y = 40;
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  let tx = 0, ty = 0, cx = 0, cy = 0, drag = false, gyro = false, lastMove = 0, lx = 0, ly = 0;
  const home = () => Math.round(ty / 360) * 360;          // position « de face » la plus proche
  const t0 = performance.now();

  v.addEventListener('pointerdown', e => {
    drag = true; lx = e.clientX; ly = e.clientY; lastMove = performance.now();
    try { v.setPointerCapture(e.pointerId); } catch (err) { /* ignoré */ }
  });
  v.addEventListener('pointermove', e => {
    if (drag) {                                            // on fait tourner la carte, sans limite
      ty += (e.clientX - lx) * 0.7;
      tx = clamp(tx - (e.clientY - ly) * 0.45, -MAX_X, MAX_X);
      lx = e.clientX; ly = e.clientY; lastMove = performance.now();
    } else if (e.pointerType === 'mouse') {                // survol à la souris : léger effet de perspective
      const b = v.getBoundingClientRect();
      ty = home() + clamp(((e.clientX - b.left) / b.width - 0.5) * 2, -1, 1) * HOVER_Y;
      tx = -clamp(((e.clientY - b.top) / b.height - 0.5) * 2, -1, 1) * MAX_X * 0.75;
      lastMove = performance.now();
    }
  });
  const release = () => { drag = false; lastMove = performance.now(); };
  v.addEventListener('pointerup', release);
  v.addEventListener('pointercancel', release);
  v.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse' && !drag) lastMove = 0; });

  const tick = now => {
    if (!v.isConnected) return;
    if (!drag && !gyro && now - lastMove > 1400) {         // repos : la carte revient de face et se balance doucement
      const t = (now - t0) / 1000;
      ty = home() + (calm ? 0 : Math.sin(t * 0.9) * 16);
      tx = calm ? 0 : Math.cos(t * 0.7) * 9;
    }
    cx += (tx - cx) * 0.12;
    cy += (ty - cy) * 0.12;
    inner.style.transform = `rotateX(${cx.toFixed(2)}deg) rotateY(${cy.toFixed(2)}deg)`;
    const a = ((cy % 360) + 540) % 360 - 180;              // angle entre -180 et 180 (0 = de face)
    face.style.setProperty('--mx', (50 + (clamp(a, -60, 60) / 60) * 46).toFixed(1) + '%');   // la lumière suit l'inclinaison
    face.style.setProperty('--my', (50 - (cx / MAX_X) * 46).toFixed(1) + '%');
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  /* Mobile : inclinaison avec le gyroscope (demande d'autorisation sur iPhone) */
  const gb = $('[data-gyro]', root);
  if (gb && window.DeviceOrientationEvent && window.matchMedia && matchMedia('(pointer: coarse)').matches) {
    gb.hidden = false;
    gb.onclick = async () => {
      try {
        if (typeof DeviceOrientationEvent.requestPermission === 'function') {
          if (await DeviceOrientationEvent.requestPermission() !== 'granted') return;
        }
        const on = e => {
          if (!v.isConnected) { window.removeEventListener('deviceorientation', on); return; }
          if (e.gamma == null || e.beta == null) return;
          gyro = true;
          ty = clamp(e.gamma, -60, 60);
          tx = clamp((55 - e.beta) * 0.8, -MAX_X, MAX_X);
        };
        window.addEventListener('deviceorientation', on);
        gb.hidden = true;
      } catch (err) { /* gyroscope indisponible */ }
    };
  }
}

/* Fenêtre de détail d'un coureur : carte 3D + jauges complètes.
   count = nombre d'exemplaires possédés ; owned = false pour signaler une carte non possédée. */
function showRiderDetail(r, count = 0, owned = null) {
  const k = kindOf(r), kd = CARD_KINDS[k], v = variantOf(r);
  const meta = k === 'rider'
    ? `${flag(r.country)} ${esc(r.specialty)}${r.team ? ' · ' + esc(r.team) : ''} · ${RARITY[r.rarity].label}${v ? ' · ' + esc(v.icon + ' ' + v.label) : ''}`
    : `${esc(kd.icon + ' ' + kd.label)}${r.team ? ' · ' + esc(r.team) : ''} · ${RARITY[r.rarity].label}`;
  const body = k !== 'rider'
    ? '<p class="muted">Carte de collection : elle se colle dans le classeur, sur la page de son équipe. Non jouable pour le moment.</p>'
    : r.rarity === 'gold'
      ? '<p class="muted">Légende du peloton : un ancien coureur, à coller dans la page des Légendes du classeur. Non jouable pour le moment.</p>'
      : (RiderStatsBars(r) || '<p class="muted">Compétences non renseignées.</p>');
  const m = openModal(`<div class="detail">
      <div class="detail-card" style="width:${kd.land ? 'min(420px,88vw)' : 'min(290px,72vw)'}">${card3DHTML(r)}</div>
      <div class="detail-info">
        <h2>${esc(r.name)}</h2>
        <p class="muted">${meta}</p>
        ${body}
        ${count ? `<p class="muted" style="margin-top:.8rem">Exemplaires : ${count}</p>`
          : owned === false ? '<p class="muted" style="margin-top:.8rem">Tu ne possèdes pas encore cette carte.</p>' : ''}
      </div>
    </div>
    <div class="row"><button class="btn primary" data-x>Fermer</button></div>`);
  $('[data-x]', m.box).onclick = m.close;
  bindViewer3D(m.box);
}

/* Tableau du barème (1er au 30e) : utilisé dans l'onglet Équipe et le Portefeuille */
function baremeTable() {
  return `<div class="table-wrap"><table>
    <thead><tr><th>Place</th><th class="num">Points de base</th><th class="num">Capitaine ×${CAPTAIN_MULT}</th></tr></thead>
    <tbody>${POSITION_POINTS.map((v, i) => `<tr><td>${ordinal(i + 1)}</td><td class="num">${v}</td>
      <td class="num">${i + 1 <= CAPTAIN_TOP ? v * CAPTAIN_MULT : '–'}</td></tr>`).join('')}
    <tr><td>Au-delà de la ${MAX_POSITION}<sup>e</sup></td><td class="num">0</td><td class="num">–</td></tr></tbody>
  </table></div>`;
}

/* ---------- Badges : texte de la condition, progression, icône, galerie ---------- */
function criteriaText(b) {
  const v = b.criteria_value, t = b.criteria_target || '';
  switch (b.criteria_type) {
    case 'cards_total':     return `Posséder ${v} carte${v > 1 ? 's' : ''}`;
    case 'riders_distinct': return `Posséder ${v} coureur${v > 1 ? 's' : ''} différent${v > 1 ? 's' : ''}`;
    case 'nation':          return `Posséder ${v} coureur${v > 1 ? 's' : ''} ${flag(t)} ${countryName(t)}`;
    case 'rarity':          return `Posséder ${v} coureur${v > 1 ? 's' : ''} ${RARITY[t]?.label || t}`;
    case 'team_complete':   return t ? `Compléter le classeur de ${t}` : `Compléter ${v} équipe${v > 1 ? 's' : ''}`;
    default:                return '';
  }
}

/* Contexte de calcul de la progression : cards = cartes possédées [{ rider_id }], riders = catalogue [{ id, team, country, rarity }] */
function makeBadgeCtx(cards, riders) {
  return { total: cards.length, owned: new Set(cards.map(c => c.rider_id)), riders };
}

/* Progression d'un badge { cur, target }. Doit rester identique à _badge_met() dans migration_badges.sql. */
function badgeProgress(b, ctx) {
  const v = b.criteria_value, t = b.criteria_target || '';
  const ownedRiders = ctx.riders.filter(r => ctx.owned.has(r.id));
  switch (b.criteria_type) {
    case 'cards_total':     return { cur: ctx.total, target: v };
    case 'riders_distinct': return { cur: ownedRiders.length, target: v };
    case 'nation':          return { cur: ownedRiders.filter(r => r.country === t).length, target: v };
    case 'rarity':          return { cur: ownedRiders.filter(r => r.rarity === t).length, target: v };
    case 'team_complete': {
      const teams = new Map();
      ctx.riders.forEach(r => {
        if (!r.team) return;
        const s = teams.get(r.team) || { total: 0, got: 0 };
        s.total++;
        if (ctx.owned.has(r.id)) s.got++;
        teams.set(r.team, s);
      });
      if (t) {
        const s = teams.get(t);
        return s ? { cur: s.got, target: Math.max(s.total, TEAM_MIN) } : { cur: 0, target: TEAM_MIN };
      }
      let done = 0;
      teams.forEach(s => { if (s.total >= TEAM_MIN && s.got === s.total) done++; });
      return { cur: done, target: v };
    }
    default: return { cur: 0, target: v };
  }
}

function badgeIcon(b) {
  return b.icon_url
    ? `<img src="${esc(b.icon_url)}" alt="" data-fb="${esc(b.icon || '🏅')}" onerror="this.replaceWith(document.createTextNode(this.dataset.fb))">`
    : esc(b.icon || '🏅');
}

/* Galerie de badges : débloqués en couleur, les autres grisés (avec leur progression si ctx est fourni) */
function badgesGalleryHTML(badges, unlocked, ctx) {
  if (!badges.length) return '<p class="muted">Aucun badge à débloquer pour le moment.</p>';
  const list = [...badges].sort((a, b) =>
    (unlocked.has(b.id) ? 1 : 0) - (unlocked.has(a.id) ? 1 : 0) || a.title.localeCompare(b.title));
  return `<div class="badges-grid">${list.map(b => {
    const at = unlocked.get(b.id);
    let foot = '';
    if (at) {
      foot = `<span class="bdate">✓ Obtenu le ${esc(new Date(at).toLocaleDateString('fr-FR'))}</span>`;
    } else if (ctx) {
      const pr = badgeProgress(b, ctx);
      const cur = Math.min(pr.cur, pr.target);
      foot = `<div class="prog"><span style="width:${pr.target ? (cur / pr.target) * 100 : 0}%"></span></div><span class="bgoal">${cur} / ${pr.target}</span>`;
    }
    return `<div class="badge-tile ${at ? 'got' : 'locked'}">
      <div class="bicon">${badgeIcon(b)}</div>
      <b>${esc(b.title)}</b>
      ${b.description ? `<span class="bgoal">${esc(b.description)}</span>` : ''}
      <span class="bgoal">${esc(criteriaText(b))}</span>
      ${foot}</div>`;
  }).join('')}</div>`;
}

/* ---------- Badges UCI (Leader du mois, Champion de l'année) ---------- */
/* Charge les badges UCI de tous les joueurs (ou d'un seul si userId est fourni).
   Renvoie { missing, byUser: Map user_id -> [badges, du plus récent au plus ancien] }.
   Silencieux si migration_uci_badges.sql n'est pas encore exécuté. */
async function loadUciBadges(userId) {
  try {
    const rows = await fetchAll(() => {
      let qy = sb.from('uci_badges').select('id,user_id,badge_type,title,period,icon_url,points,awarded_at');
      if (userId) qy = qy.eq('user_id', userId);
      return qy.order('awarded_at', { ascending: false }).order('id');
    });
    const byUser = new Map();
    rows.forEach(r => {
      if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
      byUser.get(r.user_id).push(r);
    });
    return { missing: false, byUser };
  } catch (e) {
    return { missing: true, byUser: new Map() };
  }
}

/* Icône d'un badge UCI : image si icon_url est renseignée, sinon emoji du type */
function uciIcon(b) {
  const t = UCI_TYPES[b.badge_type] || UCI_TYPES.monthly_uci_leader;
  return b.icon_url
    ? `<img src="${esc(b.icon_url)}" alt="" data-fb="${t.emoji}" onerror="this.replaceWith(document.createTextNode(this.dataset.fb))">`
    : t.emoji;
}

/* Pastilles compactes à côté d'un pseudo : tous les titres de champion, et les 3 derniers titres de leader du mois */
function uciInline(list) {
  if (!list || !list.length) return '';
  const annual = list.filter(b => b.badge_type === 'annual_uci_champion');
  const monthly = list.filter(b => b.badge_type !== 'annual_uci_champion');
  const shown = [...annual, ...monthly.slice(0, 3)];
  const extra = monthly.length - 3;
  return ` <span style="white-space:nowrap">${shown.map(b => {
    const t = UCI_TYPES[b.badge_type] || UCI_TYPES.monthly_uci_leader;
    return `<span title="${esc(b.title)}" style="cursor:help;margin-left:2px">${t.emoji}</span>`;
  }).join('')}${extra > 0 ? `<span class="muted" title="${extra} autre${extra > 1 ? 's' : ''} titre${extra > 1 ? 's' : ''} de leader du mois" style="cursor:help;font-size:12px;margin-left:3px">+${extra}</span>` : ''}</span>`;
}

/* Tuile détaillée d'un badge UCI (profil) */
function uciTileHTML(b) {
  const t = UCI_TYPES[b.badge_type] || UCI_TYPES.monthly_uci_leader;
  const annual = b.badge_type === 'annual_uci_champion';
  return `<div class="badge-tile" style="${annual ? 'border-color:#F25412;background:rgba(242,84,18,.12)' : ''}">
    <div class="bicon" style="background:${t.bg}">${uciIcon(b)}</div>
    <b>${esc(b.title)}</b>
    <span class="bgoal">${esc(t.label)} · ${b.points} pts</span>
    <span class="bdate">Décerné le ${esc(new Date(b.awarded_at).toLocaleDateString('fr-FR'))}</span></div>`;
}

/* Vitrine (3 cartes favorites) et badges d'un joueur. Silencieux si le SQL n'est pas encore installé. */
async function loadShowcase(userId) {
  try {
    const [favRows, badges, ubRows] = await Promise.all([
      q(sb.from('user_favorites').select('slot_index,rider_id,riders(*)').eq('user_id', userId)),
      q(sb.from('badges').select('*').order('criteria_type').order('criteria_value')),
      q(sb.from('user_badges').select('badge_id,unlocked_at').eq('user_id', userId)),
    ]);
    const favs = [null, null, null];
    favRows.forEach(f => { if (f.riders && f.slot_index >= 0 && f.slot_index < 3) favs[f.slot_index] = f.riders; });
    return {
      missing: false, favs,
      badges: badges.filter(b => b.is_active),
      unlocked: new Map(ubRows.map(u => [u.badge_id, u.unlocked_at])),
    };
  } catch (e) {
    return { missing: true, favs: [null, null, null], badges: [], unlocked: new Map() };
  }
}

/* Vitrine en lecture seule (profil public) */
function favsReadonlyHTML(favs) {
  if (!favs.some(Boolean)) return '<p class="muted">Aucune carte exposée pour le moment.</p>';
  return `<div class="fav-grid">${favs.map(r => r
    ? `<div class="fav-slot"><div class="card-wrap">${cardHTML(r, { cls: 'pick', attrs: `data-fav-rid="${r.id}" tabindex="0"` })}</div></div>`
    : '<div class="fav-slot"></div>').join('')}</div>`;
}

/* ---------- Données partagées ---------- */
const myCards = () => q(sb.from('user_cards').select('id,rider_id,variant,acquired_at,riders(*)').eq('owner_id', state.uid));

/* Stock de boosters non ouverts (tableau { type, quantity }, trié comme BOOSTERS) */
async function myBoosters() {
  const rows = await q(sb.from('user_boosters').select('type,quantity').eq('owner_id', state.uid).gt('quantity', 0));
  const order = Object.keys(BOOSTERS);
  return rows.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
}

/* État des récompenses quotidiennes, calculé par le serveur (jour de Paris) */
async function fetchDaily() {
  const { data, error } = await sb.rpc('daily_status');
  if (error) throw error;
  return data;
}

/* Met à jour le badge « récompense disponible » (silencieux si le SQL n'est pas encore installé) */
async function refreshDaily() {
  try {
    const st = await fetchDaily();
    state.dailyAvailable = !st.claimed;
  } catch (e) {
    state.dailyAvailable = false;
  }
  updateChrome();
}

function groupByRider(cards) {
  const m = new Map();
  for (const c of cards) {
    if (!m.has(c.rider_id)) m.set(c.rider_id, { rider: c.riders, cards: [] });
    m.get(c.rider_id).cards.push(c);
  }
  /* Les cartes à variante passent en premier : ce sont elles qu'on aligne et qu'on affiche en priorité */
  const isVar = c => (c.variant && c.variant !== 'standard' ? 1 : 0);
  m.forEach(g => {
    g.cards.sort((a, b) => isVar(b) - isVar(a));
    const vc = g.cards.find(isVar);
    if (vc) g.rider = { ...g.rider, variant: vc.variant };
  });
  return [...m.values()];
}

/* Regroupement par coureur ET par variante (collection : « Pogačar » et « Pogačar Givré » sont deux entrées) */
function groupByCard(cards) {
  const m = new Map();
  for (const c of cards) {
    const v = c.variant && c.variant !== 'standard' ? c.variant : 'standard';
    const k = `${c.rider_id}:${v}`;
    if (!m.has(k)) m.set(k, { key: k, variant: v, rider: v === 'standard' ? c.riders : { ...c.riders, variant: v }, cards: [] });
    m.get(k).cards.push(c);
  }
  return [...m.values()];
}

/* Cartes en vente (listed) ou engagées dans une équipe à venir (locked) */
async function lockInfo() {
  const listed = await q(sb.from('listings').select('card_id').eq('seller_id', state.uid).eq('status', 'active'));
  const locked = await q(sb.from('lineup_cards')
    .select('user_card_id, lineups!inner(user_id, races!inner(status))')
    .eq('lineups.user_id', state.uid).eq('lineups.races.status', 'upcoming'));
  return {
    listed: new Set(listed.map(x => x.card_id)),
    locked: new Set(locked.map(x => x.user_card_id).filter(Boolean)),
  };
}

/* Pseudos à partir d'identifiants (par paquets de 80 pour garder des adresses de requête courtes) */
async function usernames(ids) {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return {};
  const out = {};
  for (let i = 0; i < uniq.length; i += 80) {
    const rows = await q(sb.from('public_profiles').select('id,username').in('id', uniq.slice(i, i + 80)));
    rows.forEach(r => { out[r.id] = r.username; });
  }
  return out;
}

/* Grille de collection avec filtres (utilisée par « Collection » et « Profil »).
   Un clic sur une carte ouvre le détail avec les jauges complètes. */
function mountCollection(target, cards) {
  const groups = groupByCard(cards);
  const varKeys = [...new Set(groups.map(g => g.variant).filter(v => v !== 'standard'))];
  const kinds = [...new Set(groups.map(g => kindOf(g.rider)))];
  const rarityOf = g => (g.variant !== 'standard' ? g.variant : g.rider.rarity);
  const rankOf = g => (g.variant !== 'standard' ? 100 : rarityIdx(g.rider.rarity));
  target.innerHTML = `
    <div class="filters">
      <label>Rareté<select id="fr"><option value="">Toutes</option>${RARITY_ORDER.map(r => `<option value="${r}">${RARITY[r].label}</option>`).join('')}${varKeys.map(k => `<option value="${esc(k)}">${esc(variantOf({ variant: k }).icon + ' ' + variantOf({ variant: k }).label)}</option>`).join('')}</select></label>
      ${kinds.length > 1 ? `<label>Type<select id="fk"><option value="">Tous</option>${kinds.map(k => `<option value="${k}">${esc(CARD_KINDS[k].label)}</option>`).join('')}</select></label>` : ''}
      <label>Recherche<input id="fq" placeholder="Nom"></label>
      <label>Tri<select id="fs"><option value="rar">Rareté</option><option value="name">Nom</option><option value="recent">Plus récentes</option></select></label>
    </div>
    <div class="cards" id="grid"></div>`;
  const draw = () => {
    const fr = $('#fr', target).value, fk = $('#fk', target)?.value || '', fq = $('#fq', target).value.toLowerCase(), fs = $('#fs', target).value;
    const list = groups.filter(g => (!fr || rarityOf(g) === fr) && (!fk || kindOf(g.rider) === fk) && g.rider.name.toLowerCase().includes(fq));
    list.sort((a, b) => fs === 'name' ? a.rider.name.localeCompare(b.rider.name)
      : fs === 'recent' ? Math.max(...b.cards.map(c => +new Date(c.acquired_at))) - Math.max(...a.cards.map(c => +new Date(c.acquired_at)))
      : rankOf(b) - rankOf(a) || a.rider.name.localeCompare(b.rider.name));
    $('#grid', target).innerHTML = list.length
      ? list.map(g => `<div class="card-wrap">${cardHTML(g.rider, { count: g.cards.length, cls: 'pick', attrs: `data-gk="${esc(g.key)}" tabindex="0"` })}</div>`).join('')
      : `<p class="muted">Aucune carte ne correspond.</p>`;
    $$('#grid .card', target).forEach(c => {
      const open = () => {
        const g = groups.find(x => x.key === c.dataset.gk);
        if (g) showRiderDetail(g.rider, g.cards.length);
      };
      c.onclick = open;
      c.onkeydown = e => { if (e.key === 'Enter') open(); };
    });
  };
  $$('select,input', target).forEach(el => el.oninput = draw);
  draw();
}

/* =====================================================================
   CONNEXION
   ===================================================================== */
function renderAuth(mode = 'login') {
  const login = mode === 'login';
  $('#root').innerHTML = `
  <div class="auth"><div class="auth-box">
    <div class="auth-logo">${logoHTML('big')}</div>
    <p class="muted">Collectionne les coureurs, aligne ton équipe de ${TEAM_SIZE} avant chaque course et gagne des pièces selon les vraies performances.</p>
    <form id="authForm">
      <label>Pseudo<input name="u" autocomplete="username" required minlength="3" maxlength="20" pattern="[A-Za-z0-9_]{3,20}" title="3 à 20 caractères : lettres, chiffres ou _"></label>
      <label>Mot de passe<input name="p" type="password" autocomplete="${login ? 'current-password' : 'new-password'}" required minlength="6"></label>
      <button class="btn primary" type="submit">${login ? 'Se connecter' : 'Créer mon compte'}</button>
      <p id="authErr" class="error" role="alert"></p>
    </form>
    <p>${login ? 'Pas encore de compte ?' : 'Déjà un compte ?'} <a href="#" id="swap">${login ? 'Créer un compte' : 'Se connecter'}</a></p>
  </div></div>`;
  $('#swap').onclick = e => { e.preventDefault(); renderAuth(login ? 'signup' : 'login'); };
  $('#authForm').onsubmit = async e => {
    e.preventDefault();
    const f = e.target, btn = $('button', f), err = $('#authErr');
    const u = f.u.value.trim().toLowerCase(), p = f.p.value;
    const email = `${u}@velocards.game`;
    btn.disabled = true; err.textContent = '';
    const res = login
      ? await sb.auth.signInWithPassword({ email, password: p })
      : await sb.auth.signUp({ email, password: p, options: { data: { username: u } } });
    btn.disabled = false;
    if (res.error) {
      const m = res.error.message;
      err.textContent = /Invalid login/i.test(m) ? 'Pseudo ou mot de passe incorrect.'
        : /already registered|duplicate|unique/i.test(m) ? 'Ce pseudo est déjà pris.'
        : /Database error/i.test(m) ? 'Pseudo invalide ou déjà pris.'
        : m;
    } else if (!login && !res.data.session) {
      err.textContent = 'Compte créé, mais la confirmation par e-mail est activée dans Supabase : désactive « Confirm email » (voir le README).';
    }
  };
}

/* =====================================================================
   COQUE + ROUTEUR
   ===================================================================== */
const NAV = [
  ['boutique', 'Boutique'], ['collection', 'Collection'], ['classeur', 'Classeur'], ['vitrine', 'Vitrine'], ['equipe', 'Équipe'],
  ['transferts', 'Transferts'], ['messages', 'Messagerie'],
  ['classement', 'Classement UCI'],
];

function renderShell() {
  const p = state.profile;
  const me = encodeURIComponent(p.username);
  $('#root').innerHTML = `
    <header class="topbar">
      <a class="brand" href="#/boutique" aria-label="${esc(SITE_NAME)} : accueil">${logoHTML()}</a>
      <nav class="nav" id="nav" aria-label="Navigation principale">
        ${NAV.map(([k, l]) => `<a href="#/${k}" data-r="${k}">${navIcon(k)}<span>${l}</span><span class="badge" data-badge="${k}" hidden></span></a>`).join('')}
        ${p.is_admin ? `<a href="#/admin" data-r="admin">${navIcon('admin')}<span>Admin</span></a>` : ''}
      </nav>
      <div class="actions">
        <a class="wallet" id="wallet" href="#/profil/${me}" title="Ton solde : ouvre ton profil"></a>
        <a class="avatar-btn" id="avBtnTop" href="#/profil/${me}" aria-label="Mon profil" title="${esc(p.username)}">${avatarHTML(state.uid, p.username)}</a>
      </div>
    </header>
    <main id="app"></main>`;
  app = $('#app');
  updateChrome();
}

function updateChrome() {
  const w = $('#wallet'); if (w && state.profile) w.innerHTML = coin(state.profile.coins);
  const b = $('[data-badge="messages"]');
  if (b) { b.hidden = !state.unread; b.textContent = state.unread; }
  const d = $('[data-badge="recompenses"]');
  if (d) { d.hidden = !state.dailyAvailable; d.textContent = '1'; }
}

async function refreshProfile() {
  state.profile = await q(sb.from('profiles').select('*').eq('id', state.uid).single());
  const { count } = await sb.from('messages').select('id', { count: 'exact', head: true }).gt('created_at', state.profile.last_seen_messages);
  state.unread = count || 0;
  updateChrome();
}
/* L'ancienne page Portefeuille est maintenant dans le profil */
async function pageWalletRedirect() {
  location.replace('#/profil/' + encodeURIComponent(state.profile.username));
}
/* Les collections sont maintenant dans le Classeur */
async function pageVariantsRedirect() { location.replace('#/classeur'); }
/* La page Récompenses n'existe plus : les boosters gratuits sont dans la Boutique */
async function pageRewardsRedirect() { location.replace('#/boutique'); }
const ROUTES = {
  boutique: pageShop, recompenses: pageRewardsRedirect, calendrier: pageAdvent, collection: pageCollection, classeur: pageAlbum, variantes: pageVariantsRedirect, vitrine: pageShowcase, equipe: pageTeam, transferts: pageTransfers,
  messages: pageMessages, portefeuille: pageWalletRedirect, classement: pageRanking, profil: pageProfile, admin: pageAdmin,
};

async function route() {
  if (!state.uid || !app) return;
  const [rawName = 'boutique', ...args] = location.hash.replace(/^#\/?/, '').split('/');
  const name = rawName === 'boosters' ? 'boutique' : rawName;   // anciens liens « Boosters »
  const key = ROUTES[name] ? name : 'boutique';
  $$('#nav a').forEach(a => a.classList.toggle('on', a.dataset.r === key));
  $('#nav a.on')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  $('#avBtnTop')?.classList.toggle('on', key === 'profil');
  app.innerHTML = '<p class="muted">Chargement…</p>';
  document.body.dataset.route = key;
  try { await ROUTES[key](...args.map(decodeURIComponent)); }
  catch (e) { console.error(e); app.innerHTML = `<p class="error">Erreur : ${esc(e.message || e)}</p>`; }
  decorateTitle(key);
}
window.addEventListener('hashchange', route);

async function handleSession(session) {
  const uid = session?.user?.id || null;
  if (uid === state.uid && uid) return;          // simple rafraîchissement du jeton
  state.uid = uid; state.user = session?.user || null;
  if (!uid) { state.profile = null; state.dailyAvailable = false; app = null; renderAuth(); return; }
  try {
    try { await sb.rpc('check_my_badges'); } catch (e) { /* badges non installés : on continue */ }
    await refreshProfile();
    await loadVariants();
    await loadAvatars([state.uid]);
    renderShell();
    route();
  } catch (e) {
    $('#root').innerHTML = `<div class="auth"><div class="auth-box"><h2>Profil introuvable</h2><p class="error">${esc(e.message)}</p><p class="muted">Vérifie que schema.sql a bien été exécuté dans Supabase.</p></div></div>`;
  }
}
sb.auth.onAuthStateChange((_evt, session) => setTimeout(() => handleSession(session), 0));

/* =====================================================================
   BOOSTERS EN STOCK (partagé entre « Boutique » et « Récompenses »)
   ===================================================================== */
function stockHTML(stock) {
  const total = stock.reduce((s, x) => s + x.quantity, 0);
  if (!total) return '';
  return `<div class="panel stock">
    <h2>Mes boosters gratuits</h2>
    <p class="muted">Ces boosters t'appartiennent déjà : les ouvrir ne coûte aucune pièce.</p>
    <div class="stock-row">
      <span class="dpack gold"></span>
      <div class="grow"><b>${esc(BOOSTER_NAME)}</b> ×${total}</div>
      <button class="btn primary small" data-stock="${stock[0].type}">Ouvrir</button>
    </div>
  </div>`;
}

/* Ouvre un booster du stock. Renvoie true si l'ouverture a réussi. */
async function openStored(type) {
  const r = await rpc('open_stored_booster', { p_type: type });
  if (!r.ok) return false;
  showReveal('gold', r.data);
  return true;
}

function bindStock(refresh) {
  $$('[data-stock]').forEach(b => b.onclick = async () => {
    $$('[data-stock]').forEach(x => x.disabled = true);
    const ok = await openStored(b.dataset.stock);
    if (ok) refresh(); else $$('[data-stock]').forEach(x => x.disabled = false);
  });
}

/* =====================================================================
   PAGE : BOUTIQUE
   1. Boosters éphémères (offres limitées, créées par l'admin)
   2. Boosters permanents (Bronze, Argent, Or) avec leurs probabilités
   3. Offres spéciales (cartes vendues à l'unité)
   ===================================================================== */
let shopTimer = null;
let freeTimer = null;

/* « 08 h 40 min » */
const fmtHM = s => {
  const m = Math.max(1, Math.ceil(s / 60));
  return `${String(Math.floor(m / 60)).padStart(2, '0')} h ${String(m % 60).padStart(2, '0')} min`;
};

/* Boosters gratuits : 2 charges. targets = moments où chaque charge sera prête (heure du serveur) */
async function loadFreePacks() {
  try {
    const { data, error } = await sb.rpc('free_pack_status');
    if (error) throw error;
    return { ok: true, targets: data.slots.map(s => Date.now() + s * 1000) };
  } catch (e) {
    return { ok: false, targets: [Infinity, Infinity] };   // SQL pas encore installé : seulement l'achat
  }
}

/* Probabilités normalisées d'une composition : [{ rarity, pct }] (rarétés à 0 % masquées) */
function compOdds(comp) {
  const w = comp?.weights || {};
  const total = RARITY_ORDER.reduce((s, r) => s + Math.max(0, Number(w[r]) || 0), 0);
  return RARITY_ORDER
    .map(r => ({ rarity: r, pct: total ? (Math.max(0, Number(w[r]) || 0) / total) * 100 : 0 }))
    .filter(o => o.pct > 0);
}
function guaranteeText(comp) {
  const g = comp?.guarantee;
  if (!g || !g.count || !RARITY[g.rarity]) return '';
  return `Garanti : au moins ${g.count} carte${g.count > 1 ? 's' : ''} ${RARITY[g.rarity].label.toLowerCase()} ou mieux.`;
}
const ephPoolSize = b => (Array.isArray(b.composition_json?.rider_ids) ? b.composition_json.rider_ids.length : 0);

/* Les différentes compositions possibles d'un booster, avec leur chance */
function boosterScenarios() {
  const c = BOOSTER_CFG, hit = c.hit.gold + c.hit.mythic + c.hit.legendary;
  const rows = [];
  Object.entries(c.ultraNoHit).forEach(([u, p]) => rows.push({ ultra: +u, hit: 0, chance: (100 - hit) * p / 100 }));
  Object.entries(c.ultraHit).forEach(([u, p]) => rows.push({ ultra: +u, hit: 1, chance: hit * p / 100 }));
  return rows.map(r => ({ ...r, cr: BOOSTER_CARDS - r.ultra - r.hit })).sort((a, b) => b.chance - a.chance);
}
const ratesTitle = () => `Légendaire ${fmtPct2(BOOSTER_CFG.hit.legendary)} · Mythique ${fmtPct2(BOOSTER_CFG.hit.mythic)} · Gold ${fmtPct2(BOOSTER_CFG.hit.gold)} par booster`;

/* Fenêtre « Probabilités » du booster unique */
function showBoosterRates() {
  const c = BOOSTER_CFG;
  const hits = [['legendary', c.hit.legendary], ['mythic', c.hit.mythic], ['gold', c.hit.gold]];
  const m = openModal(`<h2>Probabilités : ${esc(BOOSTER_NAME)}</h2>
    <p class="muted">${BOOSTER_CARDS} cartes par booster · ${coin(BOOSTER_PRICE)}. Toutes les raretés peuvent sortir. Plus un booster contient d'ultra rares, moins il contient de communes, et inversement. Le tirage est réalisé par le serveur.</p>
    <h3>Composition d'un booster</h3>
    <div class="table-wrap"><table>
      <thead><tr><th class="num">Chance</th><th class="num">Communes / rares</th><th class="num">Ultra rares</th><th class="num">Légendaire ou mieux</th></tr></thead>
      <tbody>${boosterScenarios().map(s => `<tr><td class="num"><b>${fmtPct2(s.chance)}</b></td><td class="num">${s.cr}</td><td class="num">${s.ultra}</td><td class="num">${s.hit}</td></tr>`).join('')}</tbody>
    </table></div>
    <p class="muted" style="margin:.6rem 0 1rem">Dans le bloc commune / rare, chaque carte est commune à ${c.commonShare} % et rare à ${100 - c.commonShare} %.</p>
    <h3>Carte « éclat » (légendaire ou mieux)</h3>
    <div class="table-wrap"><table>
      <thead><tr><th>Rareté</th><th class="num">Chance par booster</th><th class="num">En moyenne</th></tr></thead>
      <tbody>${hits.map(([r, p]) => `<tr>
        <td><b style="color:${RARITY_COLOR[r]}">${esc(RARITY[r].label)}</b></td>
        <td class="num"><b>${fmtPct2(p)}</b></td>
        <td class="num">1 booster sur ${Math.round(100 / p).toLocaleString('fr-FR')}</td></tr>`).join('')}</tbody>
    </table></div>
    <p class="muted" style="margin:.8rem 0 0">Les cartes Gold (anciens coureurs) sont les plus rares du jeu. Les cartes de collections limitées (Winter...) ne sortent que dans des boosters à durée limitée.</p>
    <div class="row"><button class="btn primary" data-x>Fermer</button></div>`, { wide: true });
  $('[data-x]', m.box).onclick = m.close;
}

/* Fenêtre « Voir le contenu » d'un booster éphémère : probabilités, garantie et pool de coureurs */
async function showEphInfo(b) {
  const comp = b.composition_json || {};
  const ids = Array.isArray(comp.rider_ids) ? comp.rider_ids : [];
  let pool = [];
  if (ids.length) {
    try { pool = await q(sb.from('riders').select('*').in('id', ids.slice(0, 60))); } catch (e) { pool = []; }
    pool.sort((a, c) => rarityIdx(c.rarity) - rarityIdx(a.rarity) || a.name.localeCompare(c.name));
  }
  const odds = compOdds(comp);
  const m = openModal(`<h2>${esc(b.name)}</h2>
    ${b.description ? `<p class="muted">${esc(b.description)}</p>` : ''}
    <p><b>${comp.cards || 5} cartes</b> par booster · <b>${coin(b.price)}</b></p>
    <h3>Probabilités par carte</h3>
    <div class="odds">${odds.map(o => `<div class="odds-row"><span>${RARITY[o.rarity].label}</span><b>${fmtPct2(o.pct)}</b></div>`).join('')}</div>
    ${guaranteeText(comp) ? `<p><b>${esc(guaranteeText(comp))}</b></p>` : ''}
    <h3>${ids.length ? `Pool de coureurs (${ids.length})` : 'Pool de coureurs'}</h3>
    ${ids.length
      ? `<div class="cards">${pool.map(r => `<div class="card-wrap">${cardHTML(r)}</div>`).join('')}</div>
         ${ids.length > pool.length ? `<p class="muted" style="margin-top:.6rem">… et ${ids.length - pool.length} autre${ids.length - pool.length > 1 ? 's' : ''} coureur${ids.length - pool.length > 1 ? 's' : ''}.</p>` : ''}`
      : '<p class="muted">Pas de pool restreint : les cartes sont tirées dans tout le catalogue, selon les probabilités ci-dessus.</p>'}
    <div class="row"><button class="btn primary" data-x>Fermer</button></div>`, { wide: true });
  $('[data-x]', m.box).onclick = m.close;
}

async function pageShop() {
  if (shopTimer) { clearInterval(shopTimer); shopTimer = null; }
  if (freeTimer) { clearInterval(freeTimer); freeTimer = null; }

  let stock = [];
  try { stock = await myBoosters(); } catch (e) { stock = []; }
  let free = await loadFreePacks();
  const adv = await loadAdvent();

  let eph = [], offers = [], shopMissing = false;
  const owned = new Map();                     // rider_id -> nombre d'exemplaires possédés
  try {
    const [e, o, ownedRows] = await Promise.all([
      q(sb.from('ephemeral_boosters').select('*').eq('is_active', true).gt('end_date', new Date().toISOString()).order('end_date')),
      q(sb.from('shop_cards').select('id,price,stock,rider_id,riders(*)').eq('is_active', true).order('created_at', { ascending: false })),
      fetchAll(() => sb.from('user_cards').select('rider_id').eq('owner_id', state.uid).order('id')),
    ]);
    eph = e;
    offers = o.filter(x => x.riders);
    ownedRows.forEach(c => owned.set(c.rider_id, (owned.get(c.rider_id) || 0) + 1));
  } catch (err) {
    shopMissing = true;
  }

  const isLive = b => +new Date(b.start_date) <= Date.now();

  const ephHTML = eph.map(b => {
    const live = isLive(b);
    const comp = b.composition_json || {};
    const pool = ephPoolSize(b);
    return `<article class="pack pack-eph">
      <span class="pill ${live ? 'eph-pill' : 'soon'}">${live ? 'Édition limitée' : 'Bientôt disponible'}</span>
      <div class="foil"><span>${esc(b.name)}</span>${b.image_url ? `<img src="${esc(b.image_url)}" alt="" onload="this.parentElement.classList.add('has-img')" onerror="this.remove()">` : ''}</div>
      <div class="cd-box">${live ? 'Se termine dans' : 'Commence dans'}
        <div class="cd" data-cd="${esc(live ? b.end_date : b.start_date)}">--</div></div>
      ${b.description ? `<p>${esc(b.description)}</p>` : ''}
      ${b.variant && state.variants.get(b.variant) ? `<span class="pill var-pill" style="--vc:${esc(state.variants.get(b.variant).color)}">${esc(state.variants.get(b.variant).icon)} Cartes ${esc(state.variants.get(b.variant).label)}</span>` : ''}
      <p class="pool-note">${comp.cards || 5} cartes${pool ? ` · pool de ${pool} coureur${pool > 1 ? 's' : ''}` : ' · tout le catalogue'}</p>
      <div class="btn-row">
        <button class="btn small" data-eph-info="${b.id}">ℹ️ Voir le contenu et les probabilités</button>
        <button class="btn primary" data-eph-buy="${b.id}" ${live ? '' : 'disabled'}>${live ? `Acheter pour ${coin(b.price)}` : 'Pas encore ouvert'}</button>
      </div>
    </article>`;
  }).join('');

  const offersHTML = offers.map(o => {
    const r = o.riders;
    const n = owned.get(r.id) || 0;
    const out = o.stock !== null && o.stock <= 0;
    return `<div class="card-wrap">${cardHTML(r, {
      cls: 'pick ' + (out ? 'soldout' : ''), attrs: `data-rid="${r.id}" tabindex="0"`,
      badge: n ? '✓ Possédée' : '', count: n,
    })}
      <div><b>${coin(o.price)}</b>${o.stock !== null
        ? `<br><span class="muted">${out ? 'Épuisé' : `Plus que ${o.stock} exemplaire${o.stock > 1 ? 's' : ''}`}</span>` : ''}</div>
      <button class="btn primary small" data-shop-buy="${o.id}" ${out ? 'disabled' : ''}>${out ? 'Épuisé' : 'Acheter'}</button></div>`;
  }).join('');

  app.innerHTML = `<h1>Boutique</h1>
    <p class="lead">Boosters à durée limitée, boosters permanents et cartes à l'unité. Chaque booster contient des cartes de coureurs : aligne-les avant les courses pour gagner des pièces.</p>
    ${shopMissing && state.profile.is_admin ? `<div class="panel"><b class="error">Tables de la boutique introuvables.</b>
      <span class="muted"> Exécute migration_shop.sql dans Supabase pour activer les boosters éphémères et les offres spéciales.</span></div>` : ''}
    ${adventBanner(adv)}
    ${stockHTML(stock)}

    ${eph.length ? `<section class="shop-sec">
      <h2>Boosters éphémères</h2>
      <p class="sub">Offres limitées dans le temps : une fois le compte à rebours terminé, elles disparaissent.</p>
      <div class="boosters">${ephHTML}</div></section>` : ''}

    <section class="shop-sec">
      <h2>Booster</h2>
      <div class="boosters">
        <article class="pack pack-gold">
          <span class="pack-tag">BOOSTER</span>
          <button class="pack-info" type="button" data-rates="gold" aria-label="Voir les probabilités" title="${esc(ratesTitle())}">ℹ️</button>
          <h3 class="pack-title">${esc(BOOSTER_NAME)}</h3>
          <div class="foil"><span>${esc(BOOSTER_NAME)}</span><img src="img/boosters/gold.png" alt="" onload="this.parentElement.classList.add('has-img')" onerror="this.remove()"></div>
          <div class="pack-actions fp-panel">
            ${free.ok ? '<div class="fp-row" id="freePacks"></div>' : ''}
            <div class="fp-btns">
              ${free.ok ? '<button class="btn primary" id="freeOpen" type="button">Ouvrir gratuitement</button>' : ''}
              <button class="btn ${free.ok ? '' : 'primary'}" data-open="gold" type="button">Acheter · ${coin(BOOSTER_PRICE)}</button>
            </div>
          </div>
        </article>
      </div></section>

    ${offers.length ? `<section class="shop-sec">
      <h2>Offres spéciales</h2>
      <p class="sub">Des cartes précises, vendues directement. Clique sur une carte pour voir toutes ses compétences.</p>
      <div class="cards" id="offerGrid">${offersHTML}</div></section>` : ''}`;

  bindStock(() => pageShop());

   /* ----- Boosters gratuits : 2 charges, rechargées 24 h après chaque ouverture ----- */
  const drawFree = () => {
    const box = $('#freePacks');
    if (!box) return;
    const now = Date.now();
    const left = free.targets.map(t => Math.max(0, Math.ceil((t - now) / 1000))).sort((a, b) => a - b);
    const ready = left.filter(s => s <= 0).length;
    const next = left.find(s => s > 0) || 0;
    box.innerHTML = `<span class="fp-icons" aria-hidden="true">${left.map(s => `<span class="fp-pack ${s <= 0 ? 'on' : 'used'}"><img src="img/icons/booster-mini.png" alt="" onload="this.parentElement.classList.add('has-img')" onerror="this.remove()"></span>`).join('')}</span>
      <span class="fp-text">${ready >= left.length ? 'MAX' : `⏱ ${fmtHM(next)}`}</span>`;
    box.title = ready
      ? `${ready} booster${ready > 1 ? 's' : ''} gratuit${ready > 1 ? 's' : ''} disponible${ready > 1 ? 's' : ''}`
      : `Prochain booster gratuit dans ${fmtHM(next)}`;
    const b = $('#freeOpen');
    if (b) { b.disabled = ready === 0; b.textContent = ready ? `Ouvrir gratuitement (${ready})` : 'Gratuit : en recharge'; }
  };
  if (free.ok) {
    drawFree();
    freeTimer = setInterval(() => {
      if (!$('#freePacks')) { clearInterval(freeTimer); freeTimer = null; return; }
      drawFree();
    }, 10000);
  }
  const freeBtn = $('#freeOpen');
  if (freeBtn) freeBtn.onclick = async () => {
    freeBtn.disabled = true;
    const r = await rpc('open_free_booster');
    free = await loadFreePacks();
    drawFree();
    if (r.ok) showReveal('gold', r.data);
  };

  /* ----- Booster acheté ----- */
  $$('[data-rates]').forEach(btn => btn.onclick = () => showBoosterRates());
  $$('[data-open]').forEach(btn => btn.onclick = async () => {
    if (state.profile.coins < BOOSTER_PRICE) return toast('Pas assez de pièces pour ce booster.', 'error');
    if (!await confirmBox(`Acheter un booster pour ${BOOSTER_PRICE} pièces ?`, 'Acheter')) return;
    $$('[data-open]').forEach(b => b.disabled = true);
    const r = await rpc('open_booster', { p_type: 'gold' });
    $$('[data-open]').forEach(b => b.disabled = false);
    if (!r.ok) return;
    await refreshProfile();
    showReveal('gold', r.data);
  });

  /* ----- Boosters éphémères : contenu et achat ----- */
  $$('[data-eph-info]').forEach(btn => btn.onclick = () => {
    const b = eph.find(x => x.id === btn.dataset.ephInfo);
    if (b) showEphInfo(b);
  });
  $$('[data-eph-buy]').forEach(btn => btn.onclick = async () => {
    const b = eph.find(x => x.id === btn.dataset.ephBuy);
    if (!b) return;
    if (state.profile.coins < b.price) return toast('Pas assez de pièces pour ce booster.', 'error');
    if (!await confirmBox(`Acheter « ${b.name} » pour ${b.price} pièces ?`, 'Acheter')) return;
    $$('[data-eph-buy]').forEach(x => x.disabled = true);
    const r = await rpc('buy_ephemeral_booster', { p_id: b.id });
    if (!r.ok) { pageShop(); return; }
    await refreshProfile();
    showReveal('eph', r.data, b.name);
    pageShop();
  });

  /* ----- Offres spéciales : détail et achat ----- */
  const grid = $('#offerGrid');
  if (grid) {
    const openOffer = el => {
      const c = el.closest('.card');
      if (!c) return;
      const o = offers.find(x => x.riders.id === +c.dataset.rid);
      if (!o) return;
      const n = owned.get(o.riders.id) || 0;
      showRiderDetail(o.riders, n, n > 0);
    };
    grid.onclick = e => { if (!e.target.closest('button')) openOffer(e.target); };
    grid.onkeydown = e => { if (e.key === 'Enter' && !e.target.closest('button')) openOffer(e.target); };
  }
  $$('[data-shop-buy]').forEach(btn => btn.onclick = async () => {
    const o = offers.find(x => x.id === btn.dataset.shopBuy);
    if (!o) return;
    if (state.profile.coins < o.price) return toast('Pas assez de pièces pour cette carte.', 'error');
    if (!await confirmBox(`Acheter ${o.riders.name} pour ${o.price} pièces ?`, 'Acheter')) return;
    btn.disabled = true;
    const r = await rpc('buy_shop_card', { p_shop_id: o.id });
    if (!r.ok) { pageShop(); return; }
    await refreshProfile();
    showReveal('shop', [r.data], 'Carte achetée');
    pageShop();
  });

  /* ----- Comptes à rebours (un seul minuteur pour toute la page) ----- */
  if (eph.length) {
    const tick = () => {
      const els = $$('[data-cd]');
      if (!els.length || !document.body.contains(els[0])) { clearInterval(shopTimer); shopTimer = null; return; }
      let reload = false;
      els.forEach(el => {
        const left = Math.ceil((+new Date(el.dataset.cd) - Date.now()) / 1000);
        if (left <= 0) reload = true; else el.textContent = fmtCountdown(left);
      });
      if (reload) { clearInterval(shopTimer); shopTimer = null; pageShop().catch(() => {}); }
    };
    shopTimer = setInterval(tick, 1000);
    tick();
  }
}

/* =====================================================================
   OUVERTURE DES BOOSTERS (inspirée de Pokémon TCG Pocket)
   1. le booster apparaît et flotte ; 2. on le découpe en glissant le ciseau
   le long de la ligne pointillée ; 3. la languette s'arrache (éclair, étincelles,
   son, vibration) ; 4. les cartes sont distribuées face cachée, avec une lueur
   selon leur rareté ; 5. on les retourne une par une.
   ===================================================================== */
const PK_CUT = 15;        // hauteur de la ligne de découpe, en % du booster (à ajuster selon ton visuel)
const PK_SOUND = true;    // mettre false pour couper les sons
const PK_CAPTION = true;  // nom et rareté sous la carte pendant le reveal (hors de la carte). false = rien du tout
const PK_GLOW = { rare: '#2C6BD8', ultra: '#7B3FD4', legendary: '#FFB800', mythic: '#E0A458', holographic: '#38E1FF' };

/* Points du bord dentelé de la découpe */
function pkZigzag(cut = 15, steps = 18, amp = 1.1) {
  const pts = [];
  for (let i = 0; i <= steps; i++) pts.push([(i / steps * 100).toFixed(2), (cut + (i % 2 ? amp : -amp)).toFixed(2)]);
  return pts;
}

/* Sons synthétisés (aucun fichier à ajouter) : 'tear' = déchirure, 'chime' = carte rare */
function pkSfx(kind) {
  if (!PK_SOUND) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ac = pkSfx.ac || (pkSfx.ac = new Ctx());
    if (ac.state === 'suspended') ac.resume();
    const t = ac.currentTime;
    if (kind === 'tear') {
      const len = Math.floor(ac.sampleRate * .35);
      const buf = ac.createBuffer(1, len, ac.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
      const src = ac.createBufferSource(); src.buffer = buf;
      const f = ac.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 1800;
      const g = ac.createGain();
      g.gain.setValueAtTime(.25, t); g.gain.exponentialRampToValueAtTime(.001, t + .35);
      src.connect(f); f.connect(g); g.connect(ac.destination); src.start(t);
    } else {
      [660, 880, 1320].forEach((fr, i) => {
        const o = ac.createOscillator(), g = ac.createGain(), s = t + i * .07;
        o.type = 'sine'; o.frequency.value = fr;
        g.gain.setValueAtTime(.0001, s);
        g.gain.exponentialRampToValueAtTime(.15, s + .02);
        g.gain.exponentialRampToValueAtTime(.0001, s + .5);
        o.connect(g); g.connect(ac.destination); o.start(s); o.stop(s + .55);
      });
    }
  } catch (e) { /* pas de son : on continue */ }
}

/* type = 'bronze' | 'silver' | 'gold' | 'eph' (booster éphémère) | 'shop' (carte seule, sans booster) */
function showReveal(type, cards, title) {
  const rank = c => rarityIdx(c.rarity) + (c.variant && c.variant !== 'standard' ? 10 : 0);
  cards = [...cards].sort((a, b) => rank(a) - rank(b)); // les plus rares et les variantes à la fin
  const heading = title || BOOSTERS[type]?.name || 'Ouverture';
  const hasPack = type !== 'shop';
  const packType = BOOSTERS[type] ? type : 'eph';
  const img = BOOSTERS[type] ? `img/boosters/${type}.png` : '';
  const pts = pkZigzag(PK_CUT).map(([x, y]) => `${x}% ${y}%`);
  const topClip = `polygon(0 0, 100% 0, ${[...pts].reverse().join(', ')})`;
  const bodyClip = `polygon(${pts.join(', ')}, 100% 100%, 0 100%)`;

  const ov = document.createElement('div');
  ov.className = 'pk-overlay';
  ov.setAttribute('role', 'dialog');
  ov.setAttribute('aria-modal', 'true');
  ov.setAttribute('aria-label', heading);
  ov.innerHTML = `
    ${hasPack ? `<section class="pk-phase" id="pkPack">
      <h2 class="pk-title">${esc(heading)}</h2>
      <p class="pk-hint" id="pkHint">Glisse le ciseau ✂ le long de la ligne pointillée pour découper le booster</p>
      <div class="pk pk-${packType}" id="pkEl" style="--cut:${PK_CUT}%;${img ? `--pk-img:url('${img}')` : ''}">
        <div class="pk-part pk-body" style="clip-path:${bodyClip}"></div>
        <div class="pk-part pk-top" id="pkTop" style="clip-path:${topClip}"></div>
        <span class="pk-name">${esc(heading)}</span>
        <span class="pk-light" aria-hidden="true"></span>
        <span class="pk-sheen" aria-hidden="true"></span>
        <div class="pk-cut" id="pkCut">
          <span class="pk-slice" id="pkSlice"></span>
          <button class="pk-handle" id="pkHandle" type="button" aria-label="Découper le booster">✂</button>
        </div>
      </div>
      <button class="btn" id="pkAuto" type="button">Ouvrir sans découper</button>
    </section>` : ''}

    <section class="pk-phase pk-cards" id="pkCards" hidden>
      <div class="pk-bar">
        <span class="pk-count" id="pkCount"></span>
        <button class="btn small" id="pkSkip" type="button">Passer ⏭</button>
      </div>
      <div class="pk-deck" id="pkDeck"></div>
      <p class="pk-cap" id="pkCap"></p>
      <p class="pk-hint" id="pkHint2"></p>
      <button class="btn primary" id="pkNext" type="button" hidden>Carte suivante ▼</button>
      <div class="pk-dots" id="pkDots">${cards.map(() => '<i></i>').join('')}</div>
    </section>

    <section class="pk-phase pk-sum" id="pkSum" hidden>
      <h2 class="pk-title">${esc(heading)}</h2>
      <p class="pk-hint">${cards.length} carte${cards.length > 1 ? 's' : ''} obtenue${cards.length > 1 ? 's' : ''}</p>
      <div class="pk-sum-grid">${cards.map(c => `<div class="pk-sum-item">${cardHTML({ ...c, id: c.rider_id })}<small>${esc(c.name)}</small></div>`).join('')}</div>
      <button class="btn primary" id="revClose" type="button">Terminer</button>
    </section>`;
  document.body.append(ov);

  const onKey = e => {
    if (e.key === 'Escape') { close(); return; }
    if (!stageOn) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); advance(e.key === 'ArrowDown' ? 'down' : 'up'); }
    else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (revealed) advance('up'); else flipCurrent(); }
  };
  const close = () => { document.removeEventListener('keydown', onKey); ov.remove(); };
  document.addEventListener('keydown', onKey);
  $('#revClose', ov).onclick = close;

  /* ----- Phase 2 : les cartes, une par une ----- */
  const deck = $('#pkDeck', ov), cap = $('#pkCap', ov), hint2 = $('#pkHint2', ov), nextBtn = $('#pkNext', ov);
  const dots = $$('#pkDots i', ov);
  let idx = 0, revealed = false, busy = false, stageOn = false, lastWheel = 0;

  const mk = i => {
    const c = cards[i];
    const el = document.createElement('div');
    el.className = 'flip pk-card';
    if (CARD_KINDS[kindOf(c)].land) el.classList.add('land');
    el.dataset.rar = c.rarity;
    el.setAttribute('role', 'button');
    el.tabIndex = 0;
    el.setAttribute('aria-label', `Carte ${i + 1} sur ${cards.length} : touche pour la retourner`);
    const isLand = CARD_KINDS[kindOf(c)].land;
    el.innerHTML = `<div class="flip-in">
      <div class="face back"><span class="cback-fb">${rimSVG(isLand)}<b>VC</b></span><img src="img/card-back${isLand ? '-land' : ''}.png" alt="" onload="this.parentElement.classList.add('has-img')" onerror="if(!this.dataset.f){this.dataset.f=1;this.src='img/card-back.png'}else this.remove()"></div>
      <div class="face front">${cardHTML({ ...c, id: c.rider_id })}</div>
    </div>`;
    return el;
  };

  const refresh = () => {
    const c = cards[idx], last = idx >= cards.length - 1;
    $('#pkCount', ov).textContent = `${idx + 1} / ${cards.length}`;
    dots.forEach((d, i) => { d.className = i < idx ? 'done' : i === idx ? 'cur' : ''; });
    cap.textContent = revealed && PK_CAPTION ? `${c.name} · ${RARITY[c.rarity]?.label || ''}` : '';
    hint2.textContent = !revealed
      ? 'Touche la carte pour la retourner'
      : last ? 'Balaie vers le haut ou vers le bas pour voir ton butin'
             : 'Balaie vers le haut ou vers le bas pour la carte suivante';
    nextBtn.hidden = !revealed;
    nextBtn.textContent = last ? 'Voir mon butin ▼' : 'Carte suivante ▼';
  };

  const flipCurrent = () => {
    if (revealed || busy) return;
    const f = deck.lastElementChild;
    if (!f) return;
    revealed = true;
    f.classList.add('up');
    const rar = cards[idx].rarity, vv = variantOf(cards[idx]);
    if (rarityIdx(rar) >= 2 || vv) {                         // ultra, légendaire, mythique, holographique
      ov.style.setProperty('--flash', (vv && vv.color) || PK_GLOW[rar] || '#fff');
      ov.classList.remove('rare-flash'); void ov.offsetWidth; ov.classList.add('rare-flash');
      f.classList.add('landed');
      pkSfx('chime');
      if (navigator.vibrate) navigator.vibrate(rarityIdx(rar) >= 3 ? [60, 40, 90] : 40);
    }
    refresh();
  };

  const toSummary = () => {
    stageOn = false;
    ov.classList.remove('stage');
    $('#pkCards', ov).hidden = true;
    $('#pkSum', ov).hidden = false;
  };

  /* dir = 'up' ou 'down' : sens du balayage (la carte part dans ce sens, la suivante arrive de l'autre côté) */
  const advance = dir => {
    if (busy || !stageOn) return;
    if (!revealed) { flipCurrent(); return; }          // un balayage sur une carte cachée la retourne d'abord
    if (idx >= cards.length - 1) { toSummary(); return; }
    busy = true;
    const cur = deck.lastElementChild;
    const nxt = mk(idx + 1);
    cur.classList.remove('enter-up', 'enter-down');
    cur.classList.add(dir === 'up' ? 'exit-up' : 'exit-down');
    nxt.classList.add(dir === 'up' ? 'enter-up' : 'enter-down');
    deck.append(nxt);
    setTimeout(() => {
      cur.remove();
      idx++;
      revealed = false;
      busy = false;
      refresh();
    }, 430);
  };

  const startStage = () => {
    const pack = $('#pkPack', ov);
    if (pack) pack.remove();
    $('#pkCards', ov).hidden = false;
    ov.classList.add('stage');
    stageOn = true;
    const first = mk(0);
    first.classList.add('enter-up');
    deck.append(first);
    refresh();
  };

  /* Gestes : balayage haut / bas = carte suivante ; simple toucher = retourner */
  let sx = 0, sy = 0, tracking = false;
  ov.addEventListener('pointerdown', e => {
    if (!stageOn || e.target.closest('button')) return;
    tracking = true; sx = e.clientX; sy = e.clientY;
  });
  ov.addEventListener('pointerup', e => {
    if (!stageOn || !tracking) return;
    tracking = false;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (Math.abs(dy) > 45 && Math.abs(dy) > Math.abs(dx)) advance(dy < 0 ? 'up' : 'down');
    else if (Math.abs(dx) < 12 && Math.abs(dy) < 12 && e.target.closest('.pk-deck')) flipCurrent();
  });
  ov.addEventListener('pointercancel', () => { tracking = false; });
  ov.addEventListener('wheel', e => {
    if (!stageOn || Math.abs(e.deltaY) < 25 || Date.now() - lastWheel < 700) return;
    lastWheel = Date.now();
    advance(e.deltaY > 0 ? 'up' : 'down');
  }, { passive: true });
  nextBtn.onclick = () => advance('up');
  $('#pkSkip', ov).onclick = toSummary;

  /* Carte achetée seule (offre spéciale) : pas de booster, on commence directement par la carte */
  if (!hasPack) { startStage(); return; }

  /* ----- Phase 1 : le booster à découper ----- */
  const pkEl = $('#pkEl', ov), cut = $('#pkCut', ov), slice = $('#pkSlice', ov), handle = $('#pkHandle', ov), top = $('#pkTop', ov);
  if (img) { const t = new Image(); t.onload = () => pkEl.classList.add('has-img'); t.src = img; }

  let torn = false, dragging = false, prog = 0, tick = 0;
  const setProg = p => {
    prog = Math.max(0, Math.min(1, p));
    slice.style.width = (prog * 88) + '%';
    handle.style.left = `calc(${6 + prog * 88}% - 18px)`;
    top.style.transform = `rotate(${(-prog * 2.5).toFixed(2)}deg) translateY(${(-prog * 6).toFixed(1)}px)`;
  };
  const snapBack = () => {
    pkEl.classList.add('snap'); setProg(0); tick = 0;
    setTimeout(() => pkEl.classList.remove('snap'), 320);
  };
  const burst = () => {
    for (let i = 0; i < 28; i++) {
      const s = document.createElement('i');
      s.className = 'pk-spark';
      s.style.left = (8 + Math.random() * 84) + '%';
      s.style.top = PK_CUT + '%';
      s.style.setProperty('--dx', ((Math.random() * 2 - 1) * 190).toFixed(0) + 'px');
      s.style.setProperty('--dy', (-(40 + Math.random() * 200)).toFixed(0) + 'px');
      s.style.setProperty('--t', (0.7 + Math.random() * 0.7).toFixed(2) + 's');
      s.addEventListener('animationend', () => s.remove());
      pkEl.append(s);
    }
  };
  const tear = () => {
    if (torn) return;
    torn = true; dragging = false;
    pkEl.classList.remove('dragging');
    setProg(1);
    pkEl.classList.add('torn');
    ov.classList.add('flash');
    setTimeout(() => ov.classList.remove('flash'), 850);
    burst();
    pkSfx('tear');
    if (navigator.vibrate) navigator.vibrate([30, 40, 60]);
    $('#pkHint', ov).textContent = '';
    setTimeout(() => { const p = $('#pkPack', ov); if (p) p.classList.add('leave'); }, 650);
    setTimeout(startStage, 1150);
  };
  const auto = () => {
    if (torn) return;
    pkEl.classList.add('snap'); setProg(1);
    setTimeout(() => { pkEl.classList.remove('snap'); tear(); }, 350);
  };
  const onMove = e => {
    const b = pkEl.getBoundingClientRect();
    const p = (e.clientX - b.left) / b.width;
    if (p > prog) setProg(p);                          // la découpe ne recule jamais pendant le geste
    const t = Math.floor(prog * 8);
    if (t > tick) { tick = t; if (navigator.vibrate) navigator.vibrate(8); }
    if (prog >= .98) tear();
  };
  cut.addEventListener('pointerdown', e => {
    if (torn) return;
    dragging = true; pkEl.classList.add('dragging');
    try { cut.setPointerCapture(e.pointerId); } catch (err) { /* ignoré */ }
    onMove(e);
  });
  cut.addEventListener('pointermove', e => { if (dragging) onMove(e); });
  const end = () => {
    if (!dragging) return;
    dragging = false; pkEl.classList.remove('dragging');
    if (prog >= .88) tear(); else snapBack();
  };
  cut.addEventListener('pointerup', end);
  cut.addEventListener('pointercancel', end);
  handle.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); auto(); } });
  $('#pkAuto', ov).onclick = auto;
}

/* =====================================================================
   PAGE : COLLECTION
   ===================================================================== */
async function pageCollection() {
  const [cards, all] = await Promise.all([myCards(), q(sb.from('riders').select('id'))]);
  const groups = groupByRider(cards);
  app.innerHTML = `<h1>Ma collection</h1>
    <p class="lead">${groups.length} coureurs différents sur ${all.length} au catalogue, ${cards.length} cartes au total. Clique sur une carte pour voir ses compétences.</p>
    <div id="col"></div>`;
  if (!cards.length) {
    $('#col').innerHTML = `<div class="panel"><p>Ta vitrine est vide. <a href="#/boutique"><b>Ouvre ton premier booster</b></a> pour commencer.</p></div>`;
    return;
  }
  mountCollection($('#col'), cards);
}

/* =====================================================================
   PAGE : CLASSEUR (album façon Panini)
   Une page par équipe. Chaque case porte le numéro d'un coureur : on obtient
   la carte, puis on la COLLE soi-même dans l'album (avec animation).
   Route : #/classeur (sommaire) ou #/classeur/<équipe> (une page)
   ===================================================================== */
function albumCelebrate(host) {
  if (!host) return;
  const colors = ['#F25412', '#FFD100', '#7CD4FF', '#2FBF71', '#A56BFF', '#FF5B5B'];
  const box = document.createElement('div');
  box.className = 'confetti';
  for (let i = 0; i < 70; i++) {
    const c = document.createElement('i');
    c.style.left = (Math.random() * 100).toFixed(1) + '%';
    c.style.background = colors[i % colors.length];
    c.style.setProperty('--dx', ((Math.random() * 2 - 1) * 140).toFixed(0) + 'px');
    c.style.setProperty('--rt', ((Math.random() * 2 - 1) * 720).toFixed(0) + 'deg');
    c.style.setProperty('--t', (1.8 + Math.random() * 1.4).toFixed(2) + 's');
    c.style.setProperty('--dl', (Math.random() * 0.5).toFixed(2) + 's');
    box.append(c);
  }
  host.append(box);
  if (navigator.vibrate) navigator.vibrate([40, 40, 80]);
  setTimeout(() => box.remove(), 4200);
}

async function pageAlbum(teamKey) {
  const enc = encodeURIComponent;
  const pad3 = n => String(n).padStart(3, '0'), pad2 = n => String(n).padStart(2, '0');
  await loadVariants();
  let riders, ownedRows, stuckRows;
  try {
    [riders, ownedRows, stuckRows] = await Promise.all([
      fetchAll(() => sb.from('riders').select('*').order('name').order('id')),
      fetchAll(() => sb.from('user_cards').select('rider_id,variant').eq('owner_id', state.uid).order('id')),
      fetchAll(() => sb.from('album_stickers').select('rider_id,variant').eq('user_id', state.uid).order('rider_id')),
    ]);
  } catch (e) {
    app.innerHTML = `<h1>Classeur</h1><div class="panel"><b class="error">Le classeur n'est pas à jour.</b>
      <p class="muted" style="margin:.4rem 0 0">Exécute migration_collections.sql dans Supabase (SQL Editor), puis recharge cette page. Détail : ${esc(e.message || e)}</p></div>`;
    return;
  }
  const vk = (id, v) => `${id}:${v || 'standard'}`;
  const owned = new Map();                                    // "id:variante" -> exemplaires possédés
  ownedRows.forEach(c => { const k = vk(c.rider_id, c.variant); owned.set(k, (owned.get(k) || 0) + 1); });
  const stuck = new Set(stuckRows.map(s => vk(s.rider_id, s.variant)));   // cartes déjà collées
  const byId = new Map(riders.map(r => [r.id, r]));
  const mkEntry = (r, variant, num) => ({ r: variant === 'standard' ? r : { ...r, variant }, variant, key: vk(r.id, variant), num });
  const GEAR_ORDER = ['team_photo', 'bike', 'bottle'];

  /* ----- Les pages : équipes, puis Légendes (Gold), puis collections (Winter...) ----- */
  const pages = [];
  const tmap = new Map();
  riders.filter(r => r.rarity !== 'gold').forEach(r => {
    const key = r.team || NO_TEAM;
    if (!tmap.has(key)) tmap.set(key, { key, name: r.team || NO_TEAM_LABEL, type: 'team', riders: [], gear: [] });
    const t0 = tmap.get(key);
    (kindOf(r) === 'rider' ? t0.riders : t0.gear).push(r);
  });
  [...tmap.values()]
    .sort((a, b) => (a.key === NO_TEAM ? 1 : 0) - (b.key === NO_TEAM ? 1 : 0) || a.name.localeCompare(b.name))
    .forEach(t0 => {
      t0.riders.sort((a, b) => a.id - b.id);
      t0.gear.sort((a, b) => GEAR_ORDER.indexOf(kindOf(a)) - GEAR_ORDER.indexOf(kindOf(b)) || a.id - b.id);
      t0.entries = [...t0.riders, ...t0.gear].map(r => mkEntry(r, 'standard', 'N° ' + pad3(r.id)));
      t0.split = t0.riders.length;                            // les cartes du matériel commencent à cet index
      pages.push(t0);
    });
  const gold = riders.filter(r => r.rarity === 'gold').sort((a, b) => a.id - b.id);
  if (gold.length) {
    pages.push({ key: '_gold', name: 'Légendes du peloton', icon: '🏆', type: 'legend', split: gold.length,
      entries: gold.map((r, i) => mkEntry(r, 'standard', 'L' + pad2(i + 1))) });
  }
  state.variants.forEach(v => {
    const list = [...state.variantImg.keys()].filter(k => k.startsWith(v.key + ':'))
      .map(k => byId.get(+k.split(':')[1])).filter(Boolean).sort((a, b) => a.id - b.id);
    const hasCards = [...owned.keys()].some(k => k.endsWith(':' + v.key));
    if (!list.length || !(v.is_active || hasCards)) return;
    const pre = v.key.charAt(0).toUpperCase();
    pages.push({ key: '_v_' + v.key, name: `Collection ${v.label}`, icon: v.icon, color: v.color, type: 'variant', split: list.length,
      entries: list.map((r, i) => mkEntry(r, v.key, pre + pad2(i + 1))) });
  });
  const calc = p => {
    p.total = p.entries.length;
    p.stuck = p.entries.filter(e => stuck.has(e.key)).length;
    p.ready = p.entries.filter(e => owned.has(e.key) && !stuck.has(e.key)).length;
    p.pct = p.total ? Math.round((p.stuck / p.total) * 100) : 0;
    p.complete = p.total > 0 && p.stuck === p.total;
  };
  pages.forEach((p, i) => { p.page = i + 1; calc(p); });

  /* ----- Sommaire ----- */
  if (!teamKey) {
    const total = pages.reduce((s, p) => s + p.total, 0);
    const stuckN = pages.reduce((s, p) => s + p.stuck, 0);
    const readyN = pages.reduce((s, p) => s + p.ready, 0);
    const real = pages.filter(p => p.key !== NO_TEAM);
    const done = real.filter(p => p.complete).length;
    const gpct = total ? Math.round((stuckN / total) * 100) : 0;
    const firstReady = pages.find(p => p.ready > 0);
    app.innerHTML = `<h1>Classeur</h1>
      <section class="album-cover">
        <div class="ac-emblem"><small>VÉLOCARDS</small><b>ALBUM</b><small>${new Date().getFullYear()}</small></div>
        <div class="ac-body">
          <p class="lead" style="margin:0 0 .8rem">Une page par équipe, une page de Légendes et des pages de collections limitées. Obtiens les cartes, puis colle-les toi-même dans l'album.</p>
          <div class="stat-row">
            <div class="stat"><b>${stuckN}/${total}</b><span>cartes collées</span></div>
            <div class="stat"><b>${done}/${real.length}</b><span>pages complètes</span></div>
            <div class="stat"><b>${readyN}</b><span>à coller</span></div>
          </div>
          <div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${gpct}"><span style="width:${gpct}%"></span></div>
          ${firstReady ? `<p style="margin:1rem 0 0"><a class="btn primary" href="#/classeur/${enc(firstReady.key)}">✋ Coller mes ${readyN} carte${readyN > 1 ? 's' : ''} en attente</a></p>` : ''}
        </div>
      </section>
      <div class="filters">
        <label>Rechercher une page<input id="aq" placeholder="Ex. UAE, Winter, Légendes"></label>
        <label>Tri<select id="as"><option value="name">Ordre de l'album</option><option value="ready">Cartes à coller</option><option value="pct">Complétion</option></select></label>
      </div>
      <div class="album-tiles" id="tiles"></div>`;
    const drawTiles = () => {
      const fq = nameKey($('#aq').value), fs = $('#as').value;
      const list = pages.filter(p => !fq || nameKey(p.name).includes(fq)).sort((a, b) =>
        fs === 'ready' ? b.ready - a.ready || a.page - b.page
        : fs === 'pct' ? b.pct - a.pct || a.page - b.page
        : a.page - b.page);
      $('#tiles').innerHTML = list.length ? list.map(p => `<a class="pg-tile ${p.type === 'variant' ? 'coll' : ''} ${p.complete ? 'complete' : ''}" ${p.color ? `style="--vc:${esc(p.color)}"` : ''} href="#/classeur/${enc(p.key)}">
          <span class="pg-no">PAGE ${p.page}</span>
          ${p.ready ? `<span class="pg-ready">${p.ready} à coller</span>` : ''}
          <h3>${p.icon ? esc(p.icon) + ' ' : ''}${esc(p.name)}${p.complete ? ' ✓' : ''}</h3>
          <span class="muted">${p.stuck}/${p.total} collées · ${p.pct} %</span>
          <div class="prog"><span style="width:${p.pct}%"></span></div>
          <div class="dots">${p.entries.slice(0, 40).map(e => `<i class="${stuck.has(e.key) ? 'on' : owned.has(e.key) ? 'rdy' : ''}" style="--rc:${RARITY_COLOR[e.r.rarity] || '#999'}"></i>`).join('')}</div>
        </a>`).join('') : '<p class="muted">Aucune page ne correspond.</p>';
    };
    $('#aq').oninput = drawTiles;
    $('#as').oninput = drawTiles;
    drawTiles();
    return;
  }

  /* ----- Une page de l'album ----- */
  const t = pages.find(x => x.key === teamKey);
  if (!t) {
    app.innerHTML = `<p><a href="#/classeur">← Sommaire</a></p><p class="error">Page introuvable dans le classeur.</p>`;
    return;
  }
  const pos = pages.indexOf(t), prev = pages[pos - 1], next = pages[pos + 1];
  const dir = window._albumDir || '';
  window._albumDir = '';

  app.innerHTML = `<p class="album-top"><a href="#/classeur">← Sommaire</a></p>
    <div class="album-book ${dir ? 'dir-' + dir : ''}">
      <nav class="album-nav">
        ${prev ? `<a class="pg-arrow" data-dir="prev" href="#/classeur/${enc(prev.key)}">‹ <span>${esc(prev.name)}</span></a>` : '<span></span>'}
        <span class="muted">Page ${t.page} / ${pages.length}</span>
        ${next ? `<a class="pg-arrow" data-dir="next" href="#/classeur/${enc(next.key)}"><span>${esc(next.name)}</span> ›</a>` : '<span></span>'}
      </nav>
      <article class="album-page ${t.type === 'variant' ? 'coll' : ''}" id="apage" ${t.color ? `style="--vc:${esc(t.color)}"` : ''}>
        <header class="ap-head">
          <span class="ap-no">PAGE ${t.page}</span>
          <h2 class="ap-title">${t.icon ? esc(t.icon) + ' ' : ''}${esc(t.name)}</h2>
          <div class="ap-prog"><b id="apCount"></b><div class="prog"><span id="apBar"></span></div></div>
        </header>
        <div class="ap-stamp">PAGE COMPLÈTE !</div>
        <div class="ap-grid" id="apGrid"></div>
        <footer class="ap-foot">
          <button class="btn primary" id="stickAll" type="button" hidden></button>
          <span class="muted" id="apHint"></span>
        </footer>
      </article>
    </div>`;

  let fresh = new Map();      // clé de carte -> rang dans l'animation (cartes qu'on vient de coller)
  let busy = false;
  const entryOf = key => t.entries.find(e => e.key === key);

  const slotHTML = e => {
    const r = e.r, k = kindOf(r), kd = CARD_KINDS[k];
    const land = kd.land ? ` land land-${kd.span}` : '';
    if (stuck.has(e.key)) {
      const i = fresh.get(e.key);
      const rot = (((r.id * 37) % 7) - 3) * 0.5;
      return `<div class="slot stuck${land}${i !== undefined ? ' fresh' : ''}" style="--rot:${rot}deg;--i:${Math.min(i || 0, 12)}">
        <span class="slot-no">${esc(e.num)}</span>
        <div class="stk">${cardHTML(r, { cls: 'pick', attrs: `data-ek="${esc(e.key)}" tabindex="0"` })}</div></div>`;
    }
    if (owned.has(e.key)) {
      return `<button class="slot ready${land}" type="button" data-stick="${esc(e.key)}" aria-label="Coller ${esc(r.name)}, ${esc(e.num)}">
        <span class="slot-no">${esc(e.num)}</span>
        <div class="ghost">${cardHTML(r)}</div>
        <span class="slot-cta">COLLER</span></button>`;
    }
    const big = k !== 'rider' ? kd.icon : (t.type === 'team' ? pad3(r.id) : esc(e.num));
    const v = variantOf(r);
    return `<div class="slot empty${land}" data-ek="${esc(e.key)}" tabindex="0" role="button" aria-label="Carte manquante ${esc(r.name)}, ${esc(e.num)}">
      <span class="slot-no">${esc(e.num)}</span>
      <span class="slot-big">${big}</span>
      <span class="slot-name">${esc(r.name)}</span>
      <span class="slot-sub">${k === 'rider' ? flag(r.country) + ' ' : ''}${esc(v ? v.label : RARITY[r.rarity].label)}</span></div>`;
  };
  const heading = i => {
    if (t.type !== 'team' || t.split >= t.entries.length) return '';
    if (i === 0 && t.split > 0) return '<h3 class="ap-sub">Coureurs</h3>';
    if (i === t.split) return '<h3 class="ap-sub">Matériel et photo d\'équipe</h3>';
    return '';
  };

  const drawPage = () => {
    calc(t);
    $('#apGrid').innerHTML = t.entries.map((e, i) => heading(i) + slotHTML(e)).join('');
    $('#apCount').textContent = `${t.stuck} / ${t.total} collées`;
    $('#apBar').style.width = t.pct + '%';
    $('#apage').classList.toggle('is-complete', t.complete);
    const b = $('#stickAll');
    b.hidden = !t.ready;
    b.textContent = `✋ Tout coller (${t.ready})`;
    $('#apHint').textContent = t.ready
      ? 'Touche une case « COLLER » pour coller la carte, ou colle-les toutes d\'un coup.'
      : t.complete ? 'Page complète, bravo !' : 'Obtiens les cartes manquantes (boosters, marché) pour les coller ici.';
  };

  const stick = async keys => {
    if (busy || !keys.length) return;
    busy = true;
    const items = keys.map(k => entryOf(k)).filter(Boolean).map(e => ({ rider_id: e.r.id, variant: e.variant }));
    const res = await rpc('stick_cards_v', { p_items: items.slice(0, 200) });
    if (!res.ok) { busy = false; return; }
    const wasComplete = t.complete;
    keys.forEach(k => stuck.add(k));
    fresh = new Map(keys.map((k, i) => [k, i]));
    drawPage();
    if (navigator.vibrate) navigator.vibrate(keys.length > 1 ? [20, 30, 20] : 18);
    if (!wasComplete && t.complete) setTimeout(() => albumCelebrate($('#apage')), 500 + Math.min(keys.length, 12) * 130);
    setTimeout(() => { fresh = new Map(); busy = false; }, 900 + Math.min(keys.length, 12) * 130);
  };

  $('#apGrid').onclick = e => {
    const s = e.target.closest('[data-stick]');
    if (s) return stick([s.dataset.stick]);
    const c = e.target.closest('[data-ek]');
    if (!c) return;
    const en = entryOf(c.dataset.ek);
    if (en) showRiderDetail(en.r, owned.get(en.key) || 0, owned.has(en.key));
  };
  $('#apGrid').onkeydown = e => {
    if (e.key !== 'Enter') return;
    const c = e.target.closest('[data-ek]');
    if (c) c.click();
  };
  $('#stickAll').onclick = () => stick(t.entries.filter(e => owned.has(e.key) && !stuck.has(e.key)).map(e => e.key));
  drawPage();

  /* Tourner les pages : flèches du clavier, boutons ou balayage sur mobile */
  const go = (page, d) => { if (page) { window._albumDir = d; location.hash = '#/classeur/' + enc(page.key); } };
  $$('.pg-arrow').forEach(a => a.addEventListener('click', () => { window._albumDir = a.dataset.dir; }));
  if (window._albumKey) document.removeEventListener('keydown', window._albumKey);
  window._albumKey = e => {
    if (!location.hash.startsWith('#/classeur/') || e.target.closest('input,select,textarea')) return;
    if (e.key === 'ArrowLeft') go(prev, 'prev');
    else if (e.key === 'ArrowRight') go(next, 'next');
  };
  document.addEventListener('keydown', window._albumKey);
  let tx = 0, ty = 0;
  const book = $('.album-book');
  book.addEventListener('touchstart', e => { tx = e.touches[0].clientX; ty = e.touches[0].clientY; }, { passive: true });
  book.addEventListener('touchend', e => {
    const dx = e.changedTouches[0].clientX - tx, dy = e.changedTouches[0].clientY - ty;
    if (Math.abs(dx) > 80 && Math.abs(dy) < 50) { if (dx > 0) go(prev, 'prev'); else go(next, 'next'); }
  }, { passive: true });
}

/* =====================================================================
   PAGE : VITRINE (catalogue complet des cartes du jeu)
   Toutes les cartes existantes, même celles qu'on ne possède pas.
   Les cartes non possédées sont estompées, les possédées portent un badge.
   Filtres : nom, équipe, pays, rareté, spécialité, possession. Tri au choix.
   ===================================================================== */
async function pageShowcase() {
  const PAGE = 60;
  await loadVariants();
  const [riders, ownedRows] = await Promise.all([
    fetchAll(() => sb.from('riders').select('*').order('name').order('id')),
    fetchAll(() => sb.from('user_cards').select('rider_id,variant').eq('owner_id', state.uid).order('id')),
  ]);
  const vkey = (id, v) => `${id}:${v || 'standard'}`;
  const owned = new Map();                                   // "id:variante" -> exemplaires possédés
  ownedRows.forEach(c => { const k = vkey(c.rider_id, c.variant); owned.set(k, (owned.get(k) || 0) + 1); });
  const byId = new Map(riders.map(r => [r.id, r]));

  /* Le catalogue : toutes les cartes normales + une entrée par carte de collection (Winter...) */
  const entries = riders.map(r => ({ r, key: vkey(r.id, 'standard'), variant: 'standard' }));
  state.variantImg.forEach((_, k) => {
    const [v, id] = k.split(':');
    const base = byId.get(+id), def = state.variants.get(v);
    if (!base || !def) return;
    if (!def.is_active && !owned.has(vkey(+id, v))) return;  // collection terminée et carte non possédée : masquée
    entries.push({ r: { ...base, variant: v }, key: vkey(+id, v), variant: v });
  });

  const ownedDistinct = entries.filter(e => owned.has(e.key)).length;
  const pct = entries.length ? Math.round((ownedDistinct / entries.length) * 100) : 0;
  const varKeys = [...new Set(entries.map(e => e.variant).filter(v => v !== 'standard'))];
  const kinds = [...new Set(entries.map(e => kindOf(e.r)))];
  const teams = [...new Set(riders.map(r => r.team).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const countries = [...new Set(riders.map(r => r.country).filter(Boolean))]
    .sort((a, b) => countryName(a).localeCompare(countryName(b)));
  const specialties = SPECIALTIES.filter(s => riders.some(r => kindOf(r) === 'rider' && r.specialty === s));

  const rarityOf = e => (e.variant !== 'standard' ? e.variant : e.r.rarity);
  const rankOf = e => (e.variant !== 'standard' ? 100 : rarityIdx(e.r.rarity));
  const cmpName = (a, b) => a.r.name.localeCompare(b.r.name);
  const sorters = {
    rar: (a, b) => rankOf(b) - rankOf(a) || cmpName(a, b),
    name: cmpName,
    team: (a, b) => (a.r.team ? 0 : 1) - (b.r.team ? 0 : 1) || (a.r.team || '').localeCompare(b.r.team || '') || cmpName(a, b),
    country: (a, b) => (a.r.country ? 0 : 1) - (b.r.country ? 0 : 1) || countryName(a.r.country).localeCompare(countryName(b.r.country)) || cmpName(a, b),
  };

  app.innerHTML = `<h1>Vitrine</h1>
    <p class="lead">Toutes les cartes du jeu, même celles que tu n'as pas encore : coureurs, collections limitées, matériel et légendes. Les cartes grisées ne sont pas dans ta collection. Clique sur une carte pour la voir en détail.</p>
    <div class="panel showcase-head">
      <div class="stat"><b>${ownedDistinct} / ${entries.length}</b><span>cartes dans ta collection</span></div>
      <div class="grow">
        <div class="prog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div>
        <p class="muted" style="margin:.4rem 0 0">${pct} % du catalogue</p>
      </div>
    </div>
    <div class="filters">
      <label>Recherche<input id="sq" placeholder="Nom de la carte"></label>
      <label>Équipe<select id="st"><option value="">Toutes</option>${teams.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}</select></label>
      <label>Pays<select id="sc"><option value="">Tous</option>${countries.map(c => `<option value="${esc(c)}">${flag(c)} ${esc(countryName(c))}</option>`).join('')}</select></label>
      <label>Rareté<select id="sr"><option value="">Toutes</option>${RARITY_ORDER.map(r => `<option value="${r}">${RARITY[r].label}</option>`).join('')}${varKeys.map(k => `<option value="${esc(k)}">${esc(variantOf({ variant: k }).icon + ' ' + variantOf({ variant: k }).label)}</option>`).join('')}</select></label>
      ${kinds.length > 1 ? `<label>Type<select id="sk"><option value="">Tous</option>${kinds.map(k => `<option value="${k}">${esc(CARD_KINDS[k].label)}</option>`).join('')}</select></label>` : ''}
      <label>Spécialité<select id="ss"><option value="">Toutes</option>${specialties.map(s => `<option value="${s}">${esc(cap1(s))}</option>`).join('')}</select></label>
      <label>Possession<select id="so"><option value="">Toutes les cartes</option><option value="owned">Possédées</option><option value="missing">Manquantes</option></select></label>
      <label>Tri<select id="sort"><option value="rar">Rareté</option><option value="name">Nom</option><option value="team">Équipe</option><option value="country">Pays</option></select></label>
      <button class="btn small" id="sreset" type="button">Réinitialiser</button>
    </div>
    <p class="muted" id="scount"></p>
    <div class="cards" id="grid"></div>
    <p style="margin-top:1rem"><button class="btn" id="smore" type="button" hidden>Afficher plus</button></p>`;

  let shown = PAGE;
  const draw = () => {
    const fq = nameKey($('#sq').value), ft = $('#st').value, fc = $('#sc').value;
    const fr = $('#sr').value, fk = $('#sk')?.value || '', fs = $('#ss').value, fo = $('#so').value, fsort = $('#sort').value;
    const current = entries.filter(e =>
      (!fq || nameKey(e.r.name).includes(fq))
      && (!ft || e.r.team === ft)
      && (!fc || e.r.country === fc)
      && (!fr || rarityOf(e) === fr)
      && (!fk || kindOf(e.r) === fk)
      && (!fs || (kindOf(e.r) === 'rider' && e.r.specialty === fs))
      && (fo === 'owned' ? owned.has(e.key) : fo === 'missing' ? !owned.has(e.key) : true)
    ).sort(sorters[fsort] || sorters.rar);

    const part = current.slice(0, shown);
    $('#scount').textContent = entries.length
      ? `${current.length} carte${current.length > 1 ? 's' : ''} affichée${current.length > 1 ? 's' : ''} sur ${entries.length}`
      : '';
    $('#grid').innerHTML = part.length
      ? part.map(e => {
          const n = owned.get(e.key) || 0;
          const wide = CARD_KINDS[kindOf(e.r)].land ? ' style="grid-column: span 2"' : '';
          return `<div class="card-wrap"${wide}>${cardHTML(e.r, {
            cls: 'pick ' + (n ? '' : 'unowned'),
            attrs: `data-ek="${esc(e.key)}" tabindex="0"`,
            count: n,
            badge: n ? '✓ Possédée' : '',
          })}</div>`;
        }).join('')
      : `<p class="muted">${entries.length ? 'Aucune carte ne correspond à ces filtres.' : 'Le catalogue est vide pour le moment.'}</p>`;
    $('#smore').hidden = current.length <= shown;
  };

  const openCard = el => {
    const c = el.closest('[data-ek]');
    if (!c) return;
    const en = entries.find(x => x.key === c.dataset.ek);
    if (!en) return;
    const n = owned.get(en.key) || 0;
    showRiderDetail(en.r, n, n > 0);
  };
  $('#grid').onclick = e => openCard(e.target);
  $('#grid').onkeydown = e => { if (e.key === 'Enter') openCard(e.target); };

  $('#sq').oninput = () => { shown = PAGE; draw(); };
  ['st', 'sc', 'sr', 'sk', 'ss', 'so', 'sort'].forEach(id => { const el = $('#' + id); if (el) el.oninput = () => { shown = PAGE; draw(); }; });
  $('#smore').onclick = () => { shown += PAGE; draw(); };
  $('#sreset').onclick = () => {
    $('#sq').value = '';
    ['st', 'sc', 'sr', 'sk', 'ss', 'so'].forEach(id => { const el = $('#' + id); if (el) el.value = ''; });
    $('#sort').value = 'rar';
    shown = PAGE;
    draw();
  };
  draw();
}
/* =====================================================================
   PAGE : ÉQUIPE (courses d'un jour)
   Le joueur choisit seulement ses 8 cartes et son capitaine.
   Les points sont calculés automatiquement à la validation de la course :
   base x rareté x capitaine x coefficient de prestige de la course.
   ===================================================================== */
function raceState(r) {
  const now = Date.now(), s = +new Date(r.start_at);
  if (r.status === 'finished') return 'finished';
  if (now >= s) return 'locked';
  if (now >= s - 5 * 864e5) return 'open';
  return 'soon';
}
const STATE_LABEL = { soon: 'Bientôt', open: 'Ouverte', locked: 'Verrouillée', finished: 'Terminée' };

/* ---------- Rapport de course : détail carte par carte ----------
   lineup  : { captain_rider_id, points, coins_earned, lineup_cards: [{ rider_id, points?, riders }] }
   riderMap: Map rider_id -> coureur
   results : [{ pos, rider_id }] (classement réel enregistré en base)
   Les points stockés à la validation font foi ; à défaut, ils sont recalculés. */
function buildReport(race, lineup, riderMap, results) {
  const lcs = lineup.lineup_cards || [];
  const riders = lcs.map(lc => riderMap.get(lc.rider_id)).filter(Boolean);
  const sc = computeTeamScore(riders, lineup.captain_rider_id, results, courseMult(race));
  const stored = new Map(lcs.map(lc => [lc.rider_id, lc.points]));
  const cards = sc.cards.map(c => {
    const st = stored.get(c.rider_id);
    return { ...c, rider: riderMap.get(c.rider_id), points: st ?? c.points };
  });
  return {
    cards,
    total: lineup.points,
    coins: lineup.coins_earned,
    sum: cards.reduce((s, c) => s + c.points, 0),
  };
}

/* Bloc de rapport : synthèse, MVP et tableau « base × rareté × capitaine × course = total » */
function raceReportHTML(race, report) {
  const cm = courseMult(race);
  const sorted = [...report.cards].sort((a, b) => b.points - a.points || (a.pos ?? 99) - (b.pos ?? 99));
  const best = sorted[0] && sorted[0].points > 0 ? sorted[0] : null;
  const bestName = best?.rider?.name || '?';
  return `<div class="stat-row">
      <div class="stat"><b>${report.total}</b><span>points (+${report.coins} pièces)</span></div>
      <div class="stat"><b>${fmtMult(cm)}</b><span>coefficient de la course (${esc(TIERS[tierOf(race)].label)})</span></div>
      ${best ? `<div class="mvp-box"><b>🏆 MVP de l'équipe</b><br>${esc(bestName)} : ${best.points} points</div>` : ''}
    </div>
    <div class="table-wrap"><table class="rtable">
      <thead><tr><th>Coureur</th><th class="num">Place réelle</th><th class="num">Points de base</th><th>× Capitaine</th><th>× Course</th><th class="num">= Total</th></tr></thead>
      <tbody>${sorted.map(c => {
        const r = c.rider || { name: '?', rarity: 'common' };
        const isMvp = best && c.rider_id === best.rider_id;
        return `<tr class="${isMvp ? 'mvp' : ''}">
          <td>${esc(r.name)}${c.isCaptain ? ' <span class="captain-mark">★ Capitaine</span>' : ''}${isMvp ? '<span class="mvp-tag">🏆 MVP</span>' : ''}</td>
          <td class="num">${c.mythic ? '–' : c.pos === null ? 'hors Top ' + MAX_POSITION : ordinal(c.pos)}</td>
          <td class="num">${c.mythic ? MYTHIC_BONUS + ' (bonus)' : c.base}</td>
          <td class="mul">${c.isCaptain ? (c.captainApplied ? fmtMult(CAPTAIN_MULT) : '×1 (hors Top ' + CAPTAIN_TOP + ')') : '–'}</td>
          <td class="mul">${fmtMult(c.course)}</td>
          <td class="tot">= ${c.points}</td></tr>`;
      }).join('')}</tbody>
    </table></div>
    ${report.sum !== report.total ? `<p class="muted" style="margin:.8rem 0 0">Le total officiel (${report.total}) fait foi : il a été calculé au moment de la validation de la course. Pour les courses anciennes, le détail peut différer légèrement car la rareté comptait à l'époque.</p>` : ''}`;
}

/* Fenêtre « rapport de fin de course » (RaceSummaryModal) */
function showRaceSummary(race, report, title) {
  const m = openModal(`<h2>${esc(title || 'Rapport de course')}</h2>
    <p class="muted">${esc(race.name)} · ${tierBadge(race, { long: true })}</p>
    ${raceReportHTML(race, report)}
    <div class="row"><button class="btn primary" data-x>Fermer</button></div>`, { wide: true });
  $('[data-x]', m.box).onclick = m.close;
}

/* Fenêtre « équipe d'un concurrent » (CompetitorsLineupsModal) : cartes, capitaine, détail des points après la course */
async function showCompetitorLineup(race, entry, username, results) {
  let lcs;
  try {
    lcs = await q(sb.from('lineup_cards').select('rider_id,points,riders(*)').eq('lineup_id', entry.id));
  } catch (e) {
    try { lcs = await q(sb.from('lineup_cards').select('rider_id,riders(*)').eq('lineup_id', entry.id)); }
    catch (e2) { return toast(e2.message || 'Équipe illisible.', 'error'); }
  }
  lcs = lcs.filter(l => l.riders);
  const finished = raceState(race) === 'finished';
  const riderMap = new Map(lcs.map(l => [l.rider_id, l.riders]));
  const lineup = { captain_rider_id: entry.captain_rider_id, points: entry.points, coins_earned: entry.coins_earned, lineup_cards: lcs };
  const report = finished ? buildReport(race, lineup, riderMap, results) : null;
  const ptsOf = id => report?.cards.find(c => c.rider_id === id)?.points;
  const ordered = [...lcs].sort((a, b) =>
    (b.rider_id === entry.captain_rider_id ? 1 : 0) - (a.rider_id === entry.captain_rider_id ? 1 : 0)
    || rarityIdx(b.riders.rarity) - rarityIdx(a.riders.rarity) || a.riders.name.localeCompare(b.riders.name));

  const m = openModal(`<h2>Équipe de ${esc(username)}</h2>
    <p class="muted">${esc(race.name)} · ${tierBadge(race)}${finished ? ` · ${entry.points} points` : ''}</p>
    ${lcs.length ? `<div class="comp-grid">${ordered.map(l => {
      const cap = l.rider_id === entry.captain_rider_id;
      const pts = ptsOf(l.rider_id);
      return `<div class="card-wrap">${cardHTML(l.riders, { cls: 'pick', attrs: `data-rid="${l.rider_id}" tabindex="0"` })}
        <div class="cmark">${cap ? '<span class="captain-mark">★ Capitaine</span>' : ''}${pts !== undefined ? `<b>${pts} pts</b>` : ''}</div></div>`;
    }).join('')}</div>` : '<p class="muted">Composition indisponible.</p>'}
    ${report ? `<h3>Détail des points</h3>${raceReportHTML(race, report)}` : ''}
    <div class="row"><button class="btn primary" data-x>Fermer</button></div>`, { wide: true });
  $('[data-x]', m.box).onclick = m.close;
  const open = el => {
    const c = el.closest('[data-rid]');
    if (!c) return;
    const r = riderMap.get(+c.dataset.rid);
    if (r) showRiderDetail(r);
  };
  m.box.onclick = e => open(e.target);
  m.box.onkeydown = e => { if (e.key === 'Enter') open(e.target); };
}

/* Boutons d'acces rapide en haut de la page Equipe */
const teamTabs = active => `<div class="row" style="margin:1rem 0">
  <a class="btn ${active === 'avenir' ? 'primary' : ''}" href="#/equipe" style="text-decoration:none">📅 Courses à venir</a>
  <a class="btn ${active === 'terminees' ? 'primary' : ''}" href="#/equipe/terminees" style="text-decoration:none">🏁 Voir les courses terminées</a></div>`;
 
/* Historique : toutes les courses terminees, avec recherche par nom */
async function pageFinishedRaces() {
  const [done, mine] = await Promise.all([
    q(sb.from('races').select('*').eq('status', 'finished').order('start_at', { ascending: false }).limit(300)),
    q(sb.from('lineups').select('race_id,points,coins_earned').eq('user_id', state.uid)),
  ]);
  const mineMap = new Map(mine.map(m => [m.race_id, m]));
  const played = done.filter(r => mineMap.has(r.id)).length;
  app.innerHTML = `<h1>Équipe</h1>
    ${teamTabs('terminees')}
    <h2>Courses terminées</h2>
    <p class="lead">${done.length} course${done.length > 1 ? 's' : ''} terminée${done.length > 1 ? 's' : ''}, dont ${played} où tu avais une équipe. Clique sur une course pour voir ton rapport, le classement officiel et les équipes des autres joueurs.</p>
    <div class="filters"><label>Rechercher une course<input id="rq" placeholder="Nom de la course" autocomplete="off"></label>
      <label>Afficher<select id="rf"><option value="">Toutes</option><option value="mine">Où j'avais une équipe</option></select></label></div>
    <div class="race-list" id="rlist"></div>`;
  const draw = () => {
    const fq = nameKey($('#rq').value), fm = $('#rf').value;
    const list = done.filter(r => (!fq || nameKey(r.name).includes(fq)) && (fm !== 'mine' || mineMap.has(r.id)));
    $('#rlist').innerHTML = list.length ? list.map(r => {
      const d = mineMap.get(r.id);
      return `<a class="panel race-item t${tierOf(r)}" href="#/equipe/${r.id}" style="text-decoration:none">
        <div class="grow"><h3>${esc(r.name)}</h3><span class="muted">${fmtDate(r.start_at)} ${r.category ? '(' + esc(r.category) + ')' : ''}</span></div>
        ${tierBadge(r)}
        ${d ? `<b>${d.points} pts (+${d.coins_earned} 🪙)</b>` : '<span class="muted">Pas d\'équipe</span>'}
        <span class="pill finished">${STATE_LABEL.finished}</span></a>`;
    }).join('') : '<div class="panel"><p>Aucune course terminée ne correspond.</p></div>';
  };
  $('#rq').oninput = draw;
  $('#rf').oninput = draw;
  draw();
}
 
async function pageTeam(arg) {
  if (arg === 'terminees') return pageFinishedRaces();
  if (arg) return composer(+arg);
  const [races, mine, doneRaces] = await Promise.all([
    q(sb.from('races').select('*').eq('status', 'upcoming').order('start_at')),
    q(sb.from('lineups').select('race_id,points,coins_earned').eq('user_id', state.uid)),
    q(sb.from('races').select('*').eq('status', 'finished').order('start_at', { ascending: false }).limit(5)),
  ]);
  const mineMap = new Map(mine.map(m => [m.race_id, m]));
  app.innerHTML = `<h1>Équipe</h1>
    ${teamTabs('avenir')}
    <p class="lead">Compose ton équipe de ${TEAM_SIZE} coureurs à partir de 5 jours avant le départ, et choisis un capitaine. Elle se verrouille au départ de la vraie course. Ensuite, tes points sont calculés automatiquement d'après le classement réel : les ${MAX_POSITION} premiers rapportent des points, ton capitaine compte double s'il finit dans le Top ${CAPTAIN_TOP}, et le prestige de la course multiplie le tout (${Object.values(TIERS).map(t => `${t.label} ${fmtMult(t.mult)}`).join(', ')}).</p>
    <div class="race-list">${races.length ? races.map(r => {
      const s = raceState(r);
      return `<a class="panel race-item t${tierOf(r)}" href="#/equipe/${r.id}" style="text-decoration:none">
        <div class="grow"><h3>${esc(r.name)}</h3><span class="muted">${fmtDate(r.start_at)} ${r.category ? '(' + esc(r.category) + ')' : ''}</span></div>
        ${tierBadge(r)}
        ${mineMap.has(r.id) ? '<span class="pill">Équipe enregistrée</span>' : ''}
        <span class="pill ${s}">${STATE_LABEL[s]}</span></a>`;
    }).join('') : '<div class="panel"><p>Aucune course à venir pour le moment.</p></div>'}</div>
    ${doneRaces.length ? `<h2 style="margin-top:2rem">Dernières courses terminées</h2>
    <div class="race-list">${doneRaces.map(r => {
      const d = mineMap.get(r.id);
      return `<a class="panel race-item t${tierOf(r)}" href="#/equipe/${r.id}" style="text-decoration:none">
        <div class="grow"><h3>${esc(r.name)}</h3><span class="muted">${fmtDate(r.start_at)} ${r.category ? '(' + esc(r.category) + ')' : ''}</span></div>
        ${tierBadge(r)}
        ${d ? `<b>${d.points} pts (+${d.coins_earned} 🪙)</b>` : '<span class="muted">Pas d\'équipe</span>'}
        <span class="pill finished">${STATE_LABEL.finished}</span></a>`;
    }).join('')}</div>
    <p><a class="btn" href="#/equipe/terminees" style="text-decoration:none">🏁 Voir toutes les courses terminées</a></p>` : ''}`;
}

async function composer(raceId) {
  const race = await q(sb.from('races').select('*').eq('id', raceId).single());
  const st = raceState(race);
  const editable = st === 'open';
  const cm = courseMult(race);
  const finishedRace = st === 'finished';

  const lineupCols = withPoints => `id,captain_rider_id,points,coins_earned,lineup_cards(user_card_id,rider_id,${withPoints ? 'points,' : ''}riders(*))`;
  const getLineup = withPoints => q(sb.from('lineups').select(lineupCols(withPoints)).eq('race_id', raceId).eq('user_id', state.uid).maybeSingle());

  const [cards, lk, resRows, official] = await Promise.all([
    myCards(), lockInfo(),
    finishedRace
      ? q(sb.from('race_results').select('pos,rider_id,riders(id,name,team,country,rarity)').eq('race_id', raceId).order('pos'))
      : Promise.resolve([]),
    finishedRace
      ? q(sb.from('race_official_results').select('pos,rider_name,rider_id,riders(id,name,team,country,rarity)').eq('race_id', raceId).order('pos')).catch(() => [])
      : Promise.resolve([]),
  ]);
  let lineup;
  try { lineup = await getLineup(true); } catch (e) { lineup = await getLineup(false); }
  const results = resRows.map(r => ({ pos: r.pos, rider_id: r.rider_id }));

  /* Concurrents : visibles seulement à partir du départ de la course */
  let comps = [], compNames = {};
  if (st === 'locked' || st === 'finished') {
    try {
      comps = await q(sb.from('lineups').select('id,user_id,captain_rider_id,points,coins_earned').eq('race_id', raceId).order('points', { ascending: false }).limit(500));
      compNames = await usernames(comps.map(c => c.user_id));
      comps.sort((a, b) => st === 'finished'
        ? b.points - a.points || (compNames[a.user_id] || '').localeCompare(compNames[b.user_id] || '')
        : (compNames[a.user_id] || '').localeCompare(compNames[b.user_id] || ''));
    } catch (e) { comps = []; }
  }
  const rankOf = new Map(comps.map((c, i) => [c.id, i + 1]));

  const groups = groupByRider(cards)
    .map(g => ({ ...g, free: g.cards.filter(c => !lk.listed.has(c.id)) }))
    .filter(g => g.free.length && isPlayable(g.rider));
  const byRider = new Map(groups.map(g => [g.rider.id, g]));
  const lineupRiders = new Map((lineup?.lineup_cards || []).map(lc => [lc.rider_id, lc.riders]));
  const riderOf = rid => byRider.get(rid)?.rider || lineupRiders.get(rid);
   /* Listes pour les filtres « Equipe » et « Profil » de Ma collection */
  const myTeams = [...new Set(groups.map(g => g.rider.team).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const mySpecs = SPECIALTIES.filter(s => groups.some(g => g.rider.specialty === s));

  const sel = new Map();               // rider_id -> user_card_id
  let captain = lineup?.captain_rider_id ?? null;
  if (editable) {
    for (const lc of lineup?.lineup_cards || []) {
      const g = byRider.get(lc.rider_id);
      if (g) sel.set(lc.rider_id, g.free.find(c => c.id === lc.user_card_id)?.id || g.free[0].id);
    }
    if (captain && !sel.has(captain)) captain = null;
  } else {
    for (const lc of lineup?.lineup_cards || []) sel.set(lc.rider_id, lc.user_card_id);
  }

  /* Rapport de la course terminée : points enregistrés à la validation, carte par carte */
  const report = finishedRace && lineup ? buildReport(race, lineup, lineupRiders, results) : null;
  const scoreOf = rid => report?.cards.find(c => c.rider_id === rid);

  let resultPanel = '', top30Panel = '';
  if (finishedRace) {
    resultPanel = !lineup
      ? `<div class="panel">Tu n'avais pas aligné d'équipe sur cette course.</div>`
      : `<div class="panel">
          <div class="row"><h2 class="grow" style="margin:0">Rapport de ta course</h2><button class="btn small" id="repBtn">Ouvrir dans une fenêtre</button></div>
          ${raceReportHTML(race, report)}
        </div>`;

    const myIds = new Set((lineup?.lineup_cards || []).map(l => l.rider_id));
    const rows30 = official.length
      ? official.map(o => ({ pos: o.pos, name: o.rider_name, rider: o.riders }))
      : resRows.map(o => ({ pos: o.pos, name: o.riders?.name || '?', rider: o.riders }));
    top30Panel = `<div class="panel">
      <h2 style="margin-top:0">Classement officiel de la course</h2>
      <p class="muted">Les ${MAX_POSITION} premiers rapportent des points. « Pts de course » = points de base × coefficient de la course (${fmtMult(cm)}), avant bonus de capitaine.${official.length ? '' : ' Course validée avant la mise à jour : seuls les coureurs du jeu sont listés.'}</p>
      ${rows30.length ? `<div class="table-wrap"><table class="top30">
        <thead><tr><th class="num">Place</th><th>Coureur</th><th>Équipe</th><th class="num">Points de base</th><th class="num">Pts de course</th></tr></thead>
        <tbody>${rows30.map(o => `<tr class="${o.pos <= 3 ? 'p' + o.pos : ''} ${o.rider && myIds.has(o.rider.id) ? 'mine' : ''}">
          <td class="num">${o.pos}</td>
          <td>${o.rider ? flag(o.rider.country) + ' ' : ''}${esc(o.name)}${o.rider ? ' <span class="pill">carte du jeu</span>' : ''}</td>
          <td>${esc(o.rider?.team || '–')}</td>
          <td class="num">${basePoints(o.pos)}</td>
          <td class="num"><b>${flo(basePoints(o.pos) * cm)}</b></td></tr>`).join('')}</tbody>
      </table></div>` : '<p class="muted">Classement indisponible.</p>'}
    </div>`;
  }

  /* Compositions des concurrents */
  let compPanel = '';
  if (st === 'locked' || st === 'finished') {
    compPanel = `<div class="panel">
      <h2 style="margin-top:0">Compositions des concurrents</h2>
      <p class="muted">${comps.length
        ? `${comps.length} équipe${comps.length > 1 ? 's' : ''} alignée${comps.length > 1 ? 's' : ''}. Clique sur « Voir » pour découvrir les ${TEAM_SIZE} cartes et le capitaine d'un joueur.`
        : 'Personne n\'a aligné d\'équipe sur cette course.'}</p>
      ${comps.length ? `<label>Rechercher un joueur<input id="cq" placeholder="Pseudo" autocomplete="off" style="max-width:260px"></label>
        <div class="table-wrap" style="margin-top:.6rem"><table>
          <thead><tr>${finishedRace ? '<th class="num">#</th>' : ''}<th>Joueur</th>${finishedRace ? '<th class="num">Points</th><th class="num">Pièces</th>' : ''}<th></th></tr></thead>
          <tbody id="cbody"></tbody></table></div>
        <p style="margin:.8rem 0 0"><button class="btn small" id="cmore" hidden>Afficher plus</button></p>` : ''}
    </div>`;
  } else {
    compPanel = `<div class="panel muted">Les compositions des concurrents seront visibles dès le départ de la course : elles restent secrètes d'ici là, pour que personne ne puisse copier une équipe.</div>`;
  }

  app.innerHTML = `<p><a href="#/equipe">← Toutes les courses</a></p>
    <h1>${esc(race.name)}</h1>
    <p class="lead">${fmtDate(race.start_at)} ${race.category ? '(' + esc(race.category) + ') ' : ''}<span class="pill ${st}">${STATE_LABEL[st]}</span></p>
    <div class="panel prestige-note">${tierBadge(race, { long: true })}
      <span class="muted">${cm === 1 ? 'Barème standard : les points ne sont pas majorés.' : `Course de prestige : tous les points de cette course sont multipliés par ${fmtMult(cm)}.`}</span></div>
    ${st === 'soon' ? `<div class="panel">Les équipes ouvrent le ${fmtDate(new Date(+new Date(race.start_at) - 5 * 864e5))}.</div>` : ''}
    ${st === 'locked' ? `<div class="panel">La course a démarré : ton équipe est verrouillée. Les points seront calculés automatiquement dès la validation des résultats.</div>` : ''}
    ${resultPanel}
    ${top30Panel}
    <div class="panel">
      <div class="row"><h2 class="grow" style="margin:0">Mon équipe <span id="cnt"></span></h2>
      ${editable ? '<button class="btn primary" id="save">Enregistrer l\'équipe</button>' : ''}</div>
      <div class="slots" id="slots"></div>
      <p class="muted" style="margin:0">Points d'une carte = points de base de la place réelle (Top ${MAX_POSITION}) × bonus de rareté × capitaine (×${CAPTAIN_MULT} s'il termine dans le Top ${CAPTAIN_TOP}) × coefficient de la course (${fmtMult(cm)}). 1 point = 1 pièce.</p>
    </div>
    ${compPanel}
    <details class="panel">
      <summary><b>Voir le barème complet (1er au ${MAX_POSITION}e)</b></summary>
      <p class="muted" style="margin-top:.6rem">Points de base, avant les multiplicateurs. Coefficient de la course : ${Object.values(TIERS).map(t => `${t.label} (${t.long}) ${fmtMult(t.mult)}`).join(', ')}. Les cartes mythiques rapportent un bonus fixe de ${MYTHIC_BONUS} points, multiplié par le coefficient de la course.</p>
      ${baremeTable()}
    </details>
  ${editable ? `<h2>Ma collection</h2>
    <div class="filters">
      <label>Recherche<input id="fq" placeholder="Nom du coureur" autocomplete="off"></label>
      <label>Équipe<select id="ft"><option value="">Toutes les équipes</option>${myTeams.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}</select></label>
      <label>Profil<select id="fs"><option value="">Tous les profils</option>${mySpecs.map(s => `<option value="${s}">${esc(SPECIALTY_LABEL[s] || cap1(s))}</option>`).join('')}</select></label>
      <label>Rareté<select id="fr"><option value="">Toutes</option>${RARITY_ORDER.map(r => `<option value="${r}">${RARITY[r].label}</option>`).join('')}</select></label>
      <label>Tri<select id="fo"><option value="rar">Rareté</option><option value="name">Nom (A-Z)</option><option value="team">Équipe</option></select></label>
      <button class="btn small" id="freset" type="button">Réinitialiser</button>
    </div>
    <p class="muted" id="fcount"></p>
    <div class="cards" id="grid"></div>` : ''}`;

  /* ----- Rapport en fenêtre ----- */
  const repBtn = $('#repBtn');
  if (repBtn && report) repBtn.onclick = () => showRaceSummary(race, report, 'Rapport de ta course');

  /* ----- Compositions des concurrents ----- */
  let cshown = 50;
  const drawComps = () => {
    const body = $('#cbody');
    if (!body) return;
    const fq = nameKey($('#cq').value);
    const list = comps.filter(c => !fq || nameKey(compNames[c.user_id] || '').includes(fq));
    const part = list.slice(0, cshown);
    body.innerHTML = part.length ? part.map(c => `<tr class="${c.user_id === state.uid ? 'me' : ''}">
        ${finishedRace ? `<td class="num">${rankOf.get(c.id)}</td>` : ''}
        <td>${esc(compNames[c.user_id] || '?')}${c.user_id === state.uid ? ' (toi)' : ''}</td>
        ${finishedRace ? `<td class="num">${c.points}</td><td class="num">+${c.coins_earned}</td>` : ''}
        <td><button class="btn small" data-view="${c.id}">Voir</button></td></tr>`).join('')
      : `<tr><td colspan="${finishedRace ? 5 : 2}" class="muted">Aucun joueur ne correspond.</td></tr>`;
    $('#cmore').hidden = list.length <= cshown;
  };
  if ($('#cbody')) {
    $('#cq').oninput = () => { cshown = 50; drawComps(); };
    $('#cmore').onclick = () => { cshown += 50; drawComps(); };
    $('#cbody').onclick = e => {
      const b = e.target.closest('[data-view]');
      if (!b) return;
      const entry = comps.find(c => c.id === b.dataset.view);
      if (entry) showCompetitorLineup(race, entry, compNames[entry.user_id] || 'Joueur', results);
    };
    drawComps();
  }

  /* ----- Mon équipe ----- */
  const drawSlots = () => {
    const ids = [...sel.keys()];
    $('#cnt').textContent = `(${ids.length}/${TEAM_SIZE})`;
    $('#slots').innerHTML = Array.from({ length: TEAM_SIZE }, (_, i) => {
      const rid = ids[i];
      if (rid == null) return `<div class="slot"><span class="muted">Libre</span></div>`;
      const r = riderOf(rid);
      const isCap = captain === rid;
      const sc = scoreOf(rid);
      return `<div class="slot full"><b>${esc(r.name)}</b><span class="muted">${RARITY[r.rarity].label}</span>
        ${editable ? `<button class="cap ${isCap ? 'on' : ''}" data-cap="${rid}">${isCap ? '★ Capitaine ×' + CAPTAIN_MULT : '☆ Capitaine'}</button>`
          : (isCap ? '<span class="captain-mark">★ Capitaine</span>' : '')}
        ${sc ? `<span><b>${sc.points} pts</b></span>` : ''}</div>`;
    }).join('');
    $$('[data-cap]').forEach(b => b.onclick = () => { captain = +b.dataset.cap; drawSlots(); });
  };
 const drawGrid = () => {
    if (!editable) return;
    const fq = nameKey($('#fq').value), ft = $('#ft').value, fs = $('#fs').value, fr = $('#fr').value, fo = $('#fo').value;
    const cmpName = (a, b) => a.rider.name.localeCompare(b.rider.name);
    const sorters = {
      rar: (a, b) => rarityIdx(b.rider.rarity) - rarityIdx(a.rider.rarity) || cmpName(a, b),
      name: cmpName,
      team: (a, b) => (a.rider.team ? 0 : 1) - (b.rider.team ? 0 : 1) || (a.rider.team || '').localeCompare(b.rider.team || '') || cmpName(a, b),
    };
    const list = groups.filter(g => (!fq || nameKey(g.rider.name).includes(fq))
        && (!ft || g.rider.team === ft)
        && (!fs || g.rider.specialty === fs)
        && (!fr || g.rider.rarity === fr))
      .sort(sorters[fo] || sorters.rar);
    $('#fcount').textContent = `${list.length} coureur${list.length > 1 ? 's' : ''} affiché${list.length > 1 ? 's' : ''} sur ${groups.length}`;
    $('#grid').innerHTML = list.length ? list.map(g => `<div class="card-wrap">${cardHTML(g.rider, {
      count: g.free.length, cls: 'pick ' + (sel.has(g.rider.id) ? 'sel' : (sel.size >= TEAM_SIZE ? 'dim' : '')), attrs: `data-rid="${g.rider.id}" tabindex="0"`,
    })}</div>`).join('') : '<p class="muted">Aucun coureur ne correspond à ces filtres (les cartes en vente ne peuvent pas être alignées).</p>';
    $$('#grid .card').forEach(c => {
      const toggle = () => {
        const rid = +c.dataset.rid;
        if (sel.has(rid)) { sel.delete(rid); if (captain === rid) captain = null; }
        else if (sel.size < TEAM_SIZE) sel.set(rid, byRider.get(rid).free[0].id);
        else return toast(`Ton équipe est déjà complète (${TEAM_SIZE} coureurs).`);
        drawSlots(); drawGrid();
      };
      c.onclick = toggle; c.onkeydown = e => { if (e.key === 'Enter') toggle(); };
    });
  };
  drawSlots(); drawGrid();
  if (!editable) return;
  $$('#fq,#ft,#fs,#fr,#fo').forEach(el => { el.oninput = drawGrid; });
  $('#freset').onclick = () => {
    $('#fq').value = ''; $('#ft').value = ''; $('#fs').value = ''; $('#fr').value = ''; $('#fo').value = 'rar';
    drawGrid();
  };
   $('#save').onclick = async () => {
    if (sel.size !== TEAM_SIZE) return toast(`Il faut exactement ${TEAM_SIZE} coureurs.`, 'error');
    if (!captain) return toast('Choisis un capitaine.', 'error');
    const r = await rpc('save_lineup', { p_race_id: raceId, p_card_ids: [...sel.values()], p_captain_rider: captain });
    if (r.ok) toast('Équipe enregistrée !', 'ok');
  };
}

/* =====================================================================
   PAGE : TRANSFERTS (marché, vente, recyclage)
   ===================================================================== */
async function pageTransfers(tab = 'marche') {
  const tabs = [['marche', 'Marché'], ['vendre', 'Vendre'], ['recycler', 'Recyclage']];
  app.innerHTML = `<h1>Transferts</h1>
    <div class="tabs">${tabs.map(([k, l]) => `<a href="#/transferts/${k}" class="${k === tab ? 'on' : ''}">${l}</a>`).join('')}</div>
    <div id="tab"></div>`;
  const box = $('#tab');
  if (tab === 'vendre') return tabSell(box);
  if (tab === 'recycler') return tabRecycle(box);
  return tabMarket(box);
}

async function tabMarket(box) {
  const rows = await q(sb.from('listings')
    .select('id,price,seller_id,card_id,user_cards(rider_id,variant,riders(*))')
    .eq('status', 'active').order('created_at', { ascending: false }));
  const names = await usernames(rows.map(r => r.seller_id));
  box.innerHTML = `<p class="lead">Achète au prix demandé, ou propose moins : le vendeur accepte ou refuse dans sa messagerie.</p>
    <div class="filters">
      <label>Rareté<select id="fr"><option value="">Toutes</option>${RARITY_ORDER.map(r => `<option value="${r}">${RARITY[r].label}</option>`).join('')}</select></label>
      <label>Recherche<input id="fq" placeholder="Nom du coureur"></label>
    </div><div class="cards" id="grid"></div>`;
  const draw = () => {
    const fr = $('#fr').value, fq = $('#fq').value.toLowerCase();
    const list = rows.filter(l => { const r = l.user_cards.riders; return (!fr || r.rarity === fr) && r.name.toLowerCase().includes(fq); });
    $('#grid').innerHTML = list.length ? list.map(l => {
      const r = cardRider(l.user_cards), mine = l.seller_id === state.uid;
      return `<div class="card-wrap">${cardHTML(r)}
        <div><b>${coin(l.price)}</b><br><span class="muted">de ${esc(names[l.seller_id] || '?')}</span></div>
        ${mine ? '<span class="pill">Ton annonce</span>' : `<div class="row">
          <button class="btn primary small" data-buy="${l.id}">Acheter</button>
          <button class="btn small" data-offer="${l.id}">Négocier</button></div>`}</div>`;
    }).join('') : '<p class="muted">Aucune annonce pour le moment.</p>';
    $$('[data-buy]').forEach(b => b.onclick = async () => {
      const l = rows.find(x => x.id === b.dataset.buy);
      if (!await confirmBox(`Acheter ${l.user_cards.riders.name} pour ${l.price} pièces ?`, 'Acheter')) return;
      const r = await rpc('buy_listing', { p_listing_id: l.id });
      if (r.ok) { toast('Carte achetée !', 'ok'); await refreshProfile(); pageTransfers('marche'); }
    });
    $$('[data-offer]').forEach(b => b.onclick = async () => {
      const l = rows.find(x => x.id === b.dataset.offer);
      const v = await askNumber({ title: `Offre pour ${l.user_cards.riders.name}`, text: `Prix demandé : ${l.price} pièces. Ton offre doit être inférieure.`, value: Math.max(1, Math.floor(l.price * 0.8)), ok: 'Envoyer l\'offre' });
      if (v == null) return;
      const r = await rpc('make_offer', { p_listing_id: l.id, p_amount: v });
      if (r.ok) toast('Offre envoyée au vendeur.', 'ok');
    });
  };
  $('#fr').oninput = draw; $('#fq').oninput = draw; draw();
}

async function tabSell(box) {
  const [cards, lk, mine] = await Promise.all([
    myCards(), lockInfo(),
    q(sb.from('listings').select('id,price,user_cards(variant,riders(*))').eq('seller_id', state.uid).eq('status', 'active')),
  ]);
  const sellable = cards.filter(c => !lk.listed.has(c.id) && !lk.locked.has(c.id))
    .sort((a, b) => rarityIdx(b.riders.rarity) - rarityIdx(a.riders.rarity));
  box.innerHTML = `
    <h2>Mes annonces</h2>
    <div class="cards" id="mine">${mine.length ? mine.map(l => `<div class="card-wrap">${cardHTML(cardRider(l.user_cards))}
      <b>${coin(l.price)}</b><button class="btn danger small" data-cancel="${l.id}">Retirer</button></div>`).join('') : '<p class="muted">Aucune annonce en cours.</p>'}</div>
    <h2 style="margin-top:2rem">Mettre une carte en vente</h2>
    <p class="muted">Les cartes engagées dans une équipe à venir ne peuvent pas être vendues. Clique sur une carte pour fixer son prix.</p>
    <div class="cards">${sellable.length ? sellable.map(c => `<div class="card-wrap">${cardHTML(cardRider(c), { cls: 'pick', attrs: `data-sell="${c.id}" tabindex="0"` })}</div>`).join('') : '<p class="muted">Aucune carte disponible à la vente.</p>'}</div>`;
  $$('[data-cancel]').forEach(b => b.onclick = async () => {
    const r = await rpc('cancel_listing', { p_listing_id: b.dataset.cancel });
    if (r.ok) { toast('Annonce retirée.'); pageTransfers('vendre'); }
  });
  $$('[data-sell]').forEach(el => {
    const go = async () => {
      const c = sellable.find(x => x.id === el.dataset.sell);
      const v = await askNumber({ title: `Vendre ${c.riders.name}`, text: `Valeur de référence : ${RARITY[c.riders.rarity].value} pièces.`, value: RARITY[c.riders.rarity].value, ok: 'Mettre en vente' });
      if (v == null) return;
      const r = await rpc('create_listing', { p_card_id: c.id, p_price: v });
      if (r.ok) { toast('Carte mise en vente.', 'ok'); pageTransfers('vendre'); }
    };
    el.onclick = go; el.onkeydown = e => { if (e.key === 'Enter') go(); };
  });
}

async function tabRecycle(box) {
  const [cards, lk] = await Promise.all([myCards(), lockInfo()]);
  const dups = groupByRider(cards.filter(c => !c.variant || c.variant === 'standard')).filter(g => g.cards.length > 1)
    .sort((a, b) => rarityIdx(b.rider.rarity) - rarityIdx(a.rider.rarity));
  box.innerHTML = `<p class="lead">Recycle tes doublons contre des pièces. Tu reçois ${Math.round(RECYCLE_RATE * 100)} % de la valeur de la carte : mieux vaut vendre sur le marché quand c'est possible. Tu gardes toujours un exemplaire de chaque coureur.</p>
    <div id="dups">${dups.length ? dups.map(g => {
      const free = g.cards.filter(c => !lk.listed.has(c.id) && !lk.locked.has(c.id));
      const max = Math.min(g.cards.length - 1, free.length);
      const gain = Math.floor(RARITY[g.rider.rarity].value * RECYCLE_RATE);
      return `<div class="panel row">
        <div class="mini" style="width:96px">${cardHTML(g.rider)}</div>
        <div class="grow"><h3>${esc(g.rider.name)}</h3>
          <p class="muted">${g.cards.length} exemplaires, ${max} recyclable${max > 1 ? 's' : ''}. Gain : ${coin(gain)} par carte.</p></div>
        <label>Quantité<input type="number" min="0" max="${max}" value="${max ? 1 : 0}" style="width:90px" data-q="${g.rider.id}" ${max ? '' : 'disabled'}></label>
        <button class="btn" data-rec="${g.rider.id}" ${max ? '' : 'disabled'}>Recycler</button></div>`;
    }).join('') : '<div class="panel"><p>Tu n\'as aucun doublon pour le moment.</p></div>'}</div>`;
  $$('[data-rec]').forEach(b => b.onclick = async () => {
    const rid = +b.dataset.rec, g = dups.find(x => x.rider.id === rid);
    const n = parseInt($(`[data-q="${rid}"]`).value, 10) || 0;
    const free = g.cards.filter(c => !lk.listed.has(c.id) && !lk.locked.has(c.id));
    if (n < 1) return toast('Choisis une quantité.', 'error');
    const gain = n * Math.floor(RARITY[g.rider.rarity].value * RECYCLE_RATE);
    if (!await confirmBox(`Recycler ${n} × ${g.rider.name} pour ${gain} pièces ?`, 'Recycler')) return;
    const r = await rpc('recycle_cards', { p_card_ids: free.slice(0, n).map(c => c.id) });
    if (r.ok) { toast(`+${r.data} pièces`, 'ok'); await refreshProfile(); pageTransfers('recycler'); }
  });
}

/* =====================================================================
   PAGE : MESSAGERIE
   Offres de transfert, notifications, et cadeaux à réclamer
   (cadeau de bienvenue, cadeaux envoyés par l'admin : Bronze, Argent, Or).
   ===================================================================== */
async function pageMessages() {
  const [msgs, offers] = await Promise.all([
    q(sb.from('messages').select('*').order('created_at', { ascending: false }).limit(60)),
    q(sb.from('offers').select('id,amount,buyer_id,created_at,listings(id,price,seller_id,status,user_cards(riders(*)))').eq('status', 'pending').order('created_at', { ascending: false })),
  ]);

  /* Cadeaux liés aux messages (silencieux si le SQL des cadeaux n'est pas encore installé) */
  let gifts = {};
  try {
    const rows = await q(sb.from('user_gifts').select('id,bronze,silver,gold,claimed_at').eq('user_id', state.uid));
    gifts = Object.fromEntries(rows.map(g => [g.id, g]));
  } catch (e) { gifts = {}; }

  const active = offers.filter(o => o.listings?.status === 'active');
  const received = active.filter(o => o.buyer_id !== state.uid);
  const sent = active.filter(o => o.buyer_id === state.uid);
  const names = await usernames([...received.map(o => o.buyer_id), ...sent.map(o => o.listings.seller_id)]);
  const seenAt = +new Date(state.profile.last_seen_messages);

  const offerRow = (o, mine) => {
    const r = o.listings.user_cards.riders;
    return `<div class="panel offer"><div class="mini" style="width:74px">${cardHTML(r)}</div>
      <div class="grow"><b>${esc(r.name)}</b><br>
        ${mine ? `Ton offre : <b>${coin(o.amount)}</b> (annoncé ${coin(o.listings.price)}) à ${esc(names[o.listings.seller_id] || '?')}`
               : `${esc(names[o.buyer_id] || '?')} propose <b>${coin(o.amount)}</b> (annoncé ${coin(o.listings.price)})`}</div>
      ${mine ? `<button class="btn small danger" data-cancel-offer="${o.id}">Annuler</button>`
             : `<button class="btn small primary" data-yes="${o.id}">Accepter</button><button class="btn small" data-no="${o.id}">Refuser</button>`}</div>`;
  };

  /* Bloc cadeau d'un message : boosters offerts + bouton de réclamation (ou date de réclamation) */
  const giftBlock = m => {
    const g = m.gift_id ? gifts[m.gift_id] : null;
    if (!g) return '';
    const items = `${g.bronze ? `<span class="gift-item"><span class="dpack bronze"></span>×${g.bronze}</span>` : ''}
      ${g.silver ? `<span class="gift-item"><span class="dpack silver"></span>×${g.silver}</span>` : ''}
      ${g.gold ? `<span class="gift-item"><span class="dpack gold"></span>×${g.gold}</span>` : ''}`;
    if (g.claimed_at) {
      return `<div class="gift">${items}</div>
        <p class="muted gift-done">✓ Réclamés le ${fmtDate(g.claimed_at)}. <a href="#/boutique"><b>Ouvrir mes boosters</b></a></p>`;
    }
    return `<div class="gift">${items}<button class="btn primary" data-gift="${g.id}">Réclamer mes boosters</button></div>`;
  };

  app.innerHTML = `<h1>Messagerie</h1>
    <h2>Offres reçues</h2>${received.length ? received.map(o => offerRow(o, false)).join('') : '<p class="muted">Aucune offre en attente.</p>'}
    ${sent.length ? `<h2 style="margin-top:1.5rem">Mes offres envoyées</h2>${sent.map(o => offerRow(o, true)).join('')}` : ''}
    <h2 style="margin-top:1.5rem">Notifications</h2>
    ${msgs.length ? msgs.map(m => `<div class="msg ${m.kind} ${+new Date(m.created_at) > seenAt ? 'new' : ''}">
      <b>${esc(m.title)}</b> <time>${fmtDate(m.created_at)}</time><br><span style="white-space:pre-line">${esc(m.body)}</span>${giftBlock(m)}</div>`).join('') : '<p class="muted">Aucun message.</p>'}`;

  $$('[data-yes]').forEach(b => b.onclick = async () => {
    const r = await rpc('respond_offer', { p_offer_id: b.dataset.yes, p_accept: true });
    if (r.ok) { toast('Offre acceptée, carte vendue.', 'ok'); await refreshProfile(); pageMessages(); }
  });
  $$('[data-no]').forEach(b => b.onclick = async () => {
    const r = await rpc('respond_offer', { p_offer_id: b.dataset.no, p_accept: false });
    if (r.ok) { toast('Offre refusée.'); pageMessages(); }
  });
  $$('[data-cancel-offer]').forEach(b => b.onclick = async () => {
    const r = await rpc('cancel_offer', { p_offer_id: b.dataset.cancelOffer });
    if (r.ok) { toast('Offre annulée.'); pageMessages(); }
  });
  $$('[data-gift]').forEach(b => b.onclick = async () => {
    $$('[data-gift]').forEach(x => x.disabled = true);
    const r = await rpc('claim_gift', { p_gift_id: b.dataset.gift });
    if (r.ok) {
      const total = (r.data.bronze || 0) + (r.data.silver || 0) + (r.data.gold || 0);
      toast(`${total} booster${total > 1 ? 's' : ''} ajouté${total > 1 ? 's' : ''} à ton stock !`, 'ok');
      pageMessages();
    } else {
      $$('[data-gift]').forEach(x => x.disabled = false);
    }
  });
  await sb.rpc('mark_messages_seen');
  await refreshProfile();
}

/* =====================================================================
   PAGE : CLASSEMENT UCI (avec les badges UCI à côté des pseudos)
   ===================================================================== */
async function pageRanking() {
  const [rows, races, uci] = await Promise.all([
    q(sb.from('public_profiles').select('id,username,points_total,card_count').order('points_total', { ascending: false }).order('username').limit(100)),
    q(sb.from('races').select('id,name,start_at').eq('status', 'finished').order('start_at', { ascending: false })),
    loadUciBadges(),
  ]);
  /* Badges par pseudo (le classement d'une course ne fournit que le pseudo) */
  await loadAvatars(rows.map(r => r.id));
  const holderNames = uci.byUser.size ? await usernames([...uci.byUser.keys()]) : {};
  const byName = new Map();
  uci.byUser.forEach((list, id) => { if (holderNames[id]) byName.set(holderNames[id], list); });

  app.innerHTML = `<h1>Classement UCI</h1>
    ${uci.missing ? '' : '<p class="muted">👑 Leader UCI du mois · 🏆 Champion UCI de l\'année : survole un badge pour voir sa période.</p>'}
    <div class="filters"><label>Classement<select id="rk"><option value="">Général</option>${races.map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join('')}</select></label></div>
    <div class="table-wrap" id="tbl"></div>`;
  const drawGeneral = () => {
    $('#tbl').innerHTML = `<table><thead><tr><th>#</th><th>Joueur</th><th class="num">Points</th><th class="num">Cartes</th></tr></thead><tbody>
      ${rows.map((r, i) => `<tr class="${r.id === state.uid ? 'me' : ''}"><td>${i + 1}</td>
        <td><a href="#/profil/${encodeURIComponent(r.username)}">${esc(r.username)}</a>${uciInline(uci.byUser.get(r.id))}</td><td class="num">${r.points_total}</td><td class="num">${r.card_count}</td></tr>`).join('')}
    </tbody></table>`;
  };
  const drawRace = async id => {
    const data = await q(sb.rpc('race_ranking', { p_race_id: +id }));
    $('#tbl').innerHTML = `<table><thead><tr><th>#</th><th>Joueur</th><th class="num">Points</th><th class="num">Pièces</th></tr></thead><tbody>
      ${data.length ? data.map((r, i) => `<tr class="${r.username === state.profile.username ? 'me' : ''}"><td>${i + 1}</td>
        <td><a href="#/profil/${encodeURIComponent(r.username)}">${esc(r.username)}</a>${uciInline(byName.get(r.username))}</td><td class="num">${r.points}</td><td class="num">${r.coins_earned}</td></tr>`).join('')
        : '<tr><td colspan="4" class="muted">Personne n\'a aligné d\'équipe sur cette course.</td></tr>'}
    </tbody></table>`;
  };
  $('#rk').onchange = e => e.target.value ? drawRace(e.target.value) : drawGeneral();
  drawGeneral();
}

/* =====================================================================
   PAGE : PROFIL (photo, stats, vitrine, badges, collection)
   Le profil du joueur connecté contient aussi l'ancien « Portefeuille » :
   solde, résultats de course, barème, vitrine modifiable, progression des badges.
   ===================================================================== */
async function pageProfile(username) {
  if (!username || username === 'moi') username = state.profile.username;
  const p = await q(sb.from('public_profiles').select('*').eq('username', username.toLowerCase()).maybeSingle());
  if (!p) { app.innerHTML = '<p class="error">Joueur introuvable.</p>'; return; }
  const mine = p.id === state.uid;
  if (mine) await refreshProfile();

  const [cards, ahead, show, uci, hist, catalog] = await Promise.all([
    q(sb.from('user_cards').select('id,rider_id,variant,acquired_at,riders(*)').eq('owner_id', p.id)),
    sb.from('public_profiles').select('id', { count: 'exact', head: true }).gt('points_total', p.points_total),
    loadShowcase(p.id),
    loadUciBadges(p.id),
    mine ? q(sb.from('lineups').select('points,coins_earned,races!inner(name,start_at,status)').eq('user_id', state.uid).eq('races.status', 'finished')) : Promise.resolve([]),
    mine ? fetchAll(() => sb.from('riders').select('id,team,country,rarity').order('id')) : Promise.resolve([]),
    loadAvatars([p.id]),
  ]);
  const uciList = uci.byUser.get(p.id) || [];
  hist.sort((a, b) => +new Date(b.races.start_at) - +new Date(a.races.start_at));
  const groups = groupByRider(cards);
  const favs = show.favs;                                      // 3 emplacements : coureur ou null
  const ctx = mine ? makeBadgeCtx(cards, catalog) : null;
  const got = show.badges.filter(b => show.unlocked.has(b.id)).length;
  const counts = Object.fromEntries(RARITY_ORDER.map(r => [r, cards.filter(c => c.riders.rarity === r).length]));
  const countOf = id => groups.find(g => g.rider.id === id)?.cards.length || 0;
  const hasPhoto = !!state.avatars.get(p.id);
  const rank = (ahead.count ?? 0) + 1;

  app.innerHTML = `
    <section class="panel prof-head">
      <div class="prof-avatar">${avatarHTML(p.id, p.username, 'xl')}
        ${mine ? '<button class="prof-cam" id="avBtn" type="button" title="Changer ma photo" aria-label="Changer ma photo">📷</button><input type="file" id="avFile" accept="image/*" hidden>' : ''}</div>
      <div class="prof-info">
        <h1>${esc(p.username)}${uciInline(uciList)}</h1>
        <p class="muted">${rank}<sup>e</sup> au classement · ${p.points_total} points</p>
        ${mine ? `<div class="row">
          <button class="btn small" id="avChange" type="button">${hasPhoto ? 'Changer ma photo' : 'Ajouter une photo'}</button>
          ${hasPhoto ? '<button class="btn small danger" id="avDel" type="button">Retirer la photo</button>' : ''}
          <button class="btn small" id="logout2" type="button">Se déconnecter</button></div>` : ''}
      </div>
    </section>

    <div class="stat-row">
      ${mine ? `<div class="stat"><b>${coin(state.profile.coins)}</b><span>Solde</span></div>` : ''}
      <div class="stat"><b>${p.points_total}</b><span>points au classement UCI</span></div>
      <div class="stat"><b>${cards.length}</b><span>cartes (${groups.length} coureurs)</span></div>
      ${show.missing ? '' : `<div class="stat"><b>${got}/${show.badges.length}</b><span>badges</span></div>`}
    </div>
    <p class="muted">${RARITY_ORDER.slice().reverse().filter(r => counts[r]).map(r => `${counts[r]} ${RARITY[r].label.toLowerCase()}${counts[r] > 1 ? 's' : ''}`).join(', ') || 'Aucune carte pour le moment.'}</p>

    ${uci.missing ? '' : `<h2 style="margin-top:1.5rem">Badges UCI</h2>
      ${uciList.length
        ? `<div class="badges-grid">${uciList.map(uciTileHTML).join('')}</div>`
        : '<p class="muted">Aucun badge UCI pour le moment. Les badges de Leader du mois et de Champion de l\'année sont décernés automatiquement aux meilleurs joueurs du classement.</p>'}`}

    <h2 style="margin-top:1.5rem">${mine ? 'Ma vitrine' : 'Cartes favorites'}</h2>
    ${mine ? '<p class="muted">Expose jusqu\'à 3 cartes de ta collection en haut de ton profil public.</p>' : ''}
    ${show.missing
      ? (mine ? '<div class="panel muted">La vitrine et les badges seront disponibles dès que migration_badges.sql aura été exécuté dans Supabase.</div>' : '')
      : `<div id="favs">${mine ? '' : favsReadonlyHTML(favs)}</div>`}

    ${show.missing ? '' : `<h2 style="margin-top:1.5rem">${mine ? 'Mes badges' : 'Badges'}</h2>
      ${badgesGalleryHTML(show.badges, show.unlocked, ctx)}`}

    ${mine ? `<h2 style="margin-top:1.5rem">Mes résultats</h2>
      ${hist.length ? `<div class="table-wrap"><table><thead><tr><th>Course</th><th>Date</th><th class="num">Points</th><th class="num">Pièces gagnées</th></tr></thead><tbody>
        ${hist.map(h => `<tr><td>${esc(h.races.name)}</td><td>${fmtDate(h.races.start_at)}</td><td class="num">${h.points}</td><td class="num">+${h.coins_earned}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">Aucun résultat pour l\'instant. Compose ton équipe dans l\'onglet Équipe.</p>'}
      <h2 style="margin-top:1.5rem">Barème</h2>
      <div class="panel">
        <p>Les ${MAX_POSITION} premiers de chaque course rapportent des points de base : 1<sup>er</sup> : ${POSITION_POINTS[0]}, 2<sup>e</sup> : ${POSITION_POINTS[1]}, 3<sup>e</sup> : ${POSITION_POINTS[2]}, puis une baisse marquée jusqu'au 10<sup>e</sup> (${POSITION_POINTS[9]}) et plus douce jusqu'au ${MAX_POSITION}<sup>e</sup> (${POSITION_POINTS[MAX_POSITION - 1]}). Au-delà : 0.</p>
        <p>La rareté d'une carte ne change pas les points. Capitaine ${fmtMult(CAPTAIN_MULT)} s'il termine dans le Top ${CAPTAIN_TOP}. Coefficient de prestige de la course : ${Object.values(TIERS).map(t => `${t.label} (${t.long}) ${fmtMult(t.mult)}`).join(', ')}. 1 point = 1 pièce.</p>
        <details><summary><b>Tableau complet</b></summary>${baremeTable()}</details>
      </div>` : ''}

    <h2 style="margin-top:1.5rem">Collection</h2>
    <div id="col"></div>`;

  /* ----- Photo de profil et déconnexion ----- */
  if (mine) {
    const pick = () => $('#avFile').click();
    $('#avBtn').onclick = pick;
    $('#avChange').onclick = pick;
    $('#avFile').onchange = async e => {
      const ok = await changeAvatar(e.target.files[0]);
      e.target.value = '';
      if (ok) pageProfile(p.username);
    };
    const del = $('#avDel');
    if (del) del.onclick = async () => { if (await removeAvatar()) pageProfile(p.username); };
    $('#logout2').onclick = () => sb.auth.signOut();
  }

  /* ----- Vitrine en lecture seule (profil d'un autre joueur) ----- */
  const favBox = $('#favs');
  if (favBox && !mine) {
    const openFav = el => {
      const c = el.closest('[data-fav-rid]');
      if (!c) return;
      const r = favs.find(x => x && x.id === +c.dataset.favRid);
      if (r) showRiderDetail(r, cards.filter(x => x.rider_id === r.id).length);
    };
    favBox.onclick = e => openFav(e.target);
    favBox.onkeydown = e => { if (e.key === 'Enter') openFav(e.target); };
  }

  /* ----- Vitrine modifiable : 3 emplacements (mon profil) ----- */
  if (mine && favBox) {
    const drawFavs = () => {
      favBox.innerHTML = `<div class="fav-grid">${favs.map((r, i) => `<div class="fav-slot">${r
        ? `<div class="card-wrap">${cardHTML(r, { cls: 'pick', attrs: `data-fav-detail="${i}" tabindex="0"` })}</div>
           <div class="btn-row"><button class="btn small" data-fav-change="${i}">Changer</button><button class="btn small danger" data-fav-clear="${i}">Retirer</button></div>`
        : `<button class="fav-empty" data-fav-change="${i}"><div><span>＋</span><br>Ajouter une carte</div></button>`}</div>`).join('')}</div>`;
    };
    const saveFavs = async next => {
      const r = await rpc('set_favorites', { p_rider_ids: next.map(x => (x ? x.id : null)) });
      if (!r.ok) return false;
      next.forEach((x, i) => { favs[i] = x; });
      drawFavs();
      return true;
    };
    const pickFav = slot => {
      const taken = new Set(favs.filter((r, i) => r && i !== slot).map(r => r.id));
      const m = openModal(`<h3>Choisir une carte pour l'emplacement ${slot + 1}</h3>
        <div class="filters">
          <label>Rareté<select id="pfr"><option value="">Toutes</option>${RARITY_ORDER.map(r => `<option value="${r}">${RARITY[r].label}</option>`).join('')}</select></label>
          <label>Recherche<input id="pfq" placeholder="Nom du coureur"></label>
        </div>
        <div class="cards" id="pgrid"></div>
        <div class="row"><button class="btn" data-x>Fermer</button></div>`, { wide: true });
      const draw = () => {
        const fr = $('#pfr', m.box).value, fq = $('#pfq', m.box).value.toLowerCase();
        const list = groups.filter(g => !taken.has(g.rider.id) && (!fr || g.rider.rarity === fr) && g.rider.name.toLowerCase().includes(fq))
          .sort((a, b) => rarityIdx(b.rider.rarity) - rarityIdx(a.rider.rarity) || a.rider.name.localeCompare(b.rider.name));
        $('#pgrid', m.box).innerHTML = list.length
          ? list.map(g => `<div class="card-wrap">${cardHTML(g.rider, { cls: 'pick', attrs: `data-pick="${g.rider.id}" tabindex="0"`, count: g.cards.length })}</div>`).join('')
          : '<p class="muted">Aucune carte disponible.</p>';
      };
      const choose = async el => {
        const c = el.closest('[data-pick]');
        if (!c) return;
        const g = groups.find(x => x.rider.id === +c.dataset.pick);
        if (!g) return;
        const next = [...favs];
        next[slot] = g.rider;
        if (await saveFavs(next)) m.close();
      };
      $('#pfr', m.box).oninput = draw;
      $('#pfq', m.box).oninput = draw;
      $('#pgrid', m.box).onclick = e => choose(e.target);
      $('#pgrid', m.box).onkeydown = e => { if (e.key === 'Enter') choose(e.target); };
      $('[data-x]', m.box).onclick = m.close;
      draw();
    };
    favBox.onclick = async e => {
      const b = e.target.closest('button');
      if (b && b.dataset.favChange !== undefined) return pickFav(+b.dataset.favChange);
      if (b && b.dataset.favClear !== undefined) {
        const next = [...favs];
        next[+b.dataset.favClear] = null;
        await saveFavs(next);
        return;
      }
      const d = e.target.closest('[data-fav-detail]');
      if (d) {
        const r = favs[+d.dataset.favDetail];
        if (r) showRiderDetail(r, countOf(r.id));
      }
    };
    favBox.onkeydown = e => {
      if (e.key !== 'Enter') return;
      const d = e.target.closest('[data-fav-detail]');
      if (d) {
        const r = favs[+d.dataset.favDetail];
        if (r) showRiderDetail(r, countOf(r.id));
      }
    };
    drawFavs();
  }

  if (cards.length) mountCollection($('#col'), cards);
  else $('#col').innerHTML = '<p class="muted">Collection vide.</p>';
}

/* =====================================================================
   IMPORT DES COUREURS : parsing du format texte
   Format : Nom;PAYS;TEAM;spécialité;(Notes);rareté
   Exemple : Filippo BARONCINI;ITA;UAE Team Emirates;Un jour;(506 Un jour, 391 GC, 428 TT, 126 Sprint, 184 Grimpeur, 399 Collines);rare
   ===================================================================== */
const RARITY_ALIAS = { commune: 'common', common: 'common', rare: 'rare', ultra: 'ultra', 'ultra rare': 'ultra', legendaire: 'legendary', legendary: 'legendary', mythique: 'mythic', mythic: 'mythic', vintage: 'mythic' };

/* Libellé de spécialité (format texte) vers la spécialité stockée en base */
const SPECIALTY_ALIAS = {
  'un jour': 'classiques', classiques: 'classiques', classique: 'classiques',
  gc: 'complet', complet: 'complet', general: 'complet',
  tt: 'rouleur', chrono: 'rouleur', 'contre la montre': 'rouleur', rouleur: 'rouleur',
  sprint: 'sprinteur', sprinteur: 'sprinteur',
  grimpeur: 'grimpeur', climber: 'grimpeur',
  collines: 'puncheur', vallons: 'puncheur', hills: 'puncheur', puncheur: 'puncheur',
  vintage: 'vintage',
};

/* Libellé de compétence (dans le bloc de notes) vers la colonne de la base */
const STAT_ALIAS = {
  'un jour': 'oneday', oneday: 'oneday', 'one day': 'oneday',
  gc: 'gc', general: 'gc',
  tt: 'tt', chrono: 'tt', clm: 'tt', 'contre la montre': 'tt',
  sprint: 'sprint',
  grimpeur: 'climber', climber: 'climber',
  collines: 'hills', vallons: 'hills', hills: 'hills',
};

/* Codes pays à 3 lettres (formats usuels du cyclisme) vers codes à 2 lettres */
const ISO3_TO_ISO2 = {
  FRA: 'FR', BEL: 'BE', NED: 'NL', NLD: 'NL', ITA: 'IT', ESP: 'ES', GBR: 'GB', GER: 'DE', DEU: 'DE',
  DEN: 'DK', DNK: 'DK', SLO: 'SI', SVN: 'SI', SUI: 'CH', CHE: 'CH', AUT: 'AT', NOR: 'NO', SWE: 'SE',
  FIN: 'FI', POL: 'PL', CZE: 'CZ', SVK: 'SK', POR: 'PT', PRT: 'PT', USA: 'US', CAN: 'CA', AUS: 'AU',
  NZL: 'NZ', COL: 'CO', ECU: 'EC', MEX: 'MX', ERI: 'ER', RSA: 'ZA', ZAF: 'ZA', IRL: 'IE', LUX: 'LU',
  LAT: 'LV', LVA: 'LV', LTU: 'LT', EST: 'EE', UKR: 'UA', RUS: 'RU', KAZ: 'KZ', CRO: 'HR', HRV: 'HR',
  HUN: 'HU', ROU: 'RO', ROM: 'RO', BLR: 'BY', ISR: 'IL', JPN: 'JP', ETH: 'ET', RWA: 'RW', VEN: 'VE',
  ARG: 'AR', BRA: 'BR', CHI: 'CL', CHL: 'CL', CRC: 'CR', CRI: 'CR', BUL: 'BG', BGR: 'BG', GRE: 'GR',
  GRC: 'GR', TUR: 'TR', SRB: 'RS', BIH: 'BA', ISL: 'IS', CHN: 'CN', KOR: 'KR', IRI: 'IR', IRN: 'IR',
  UAE: 'AE', ARE: 'AE', MAR: 'MA', ALG: 'DZ', DZA: 'DZ', TUN: 'TN', EGY: 'EG', NAM: 'NA', BOL: 'BO',
  URU: 'UY', URY: 'UY', PER: 'PE', MDA: 'MD', GEO: 'GE', ARM: 'AM', AZE: 'AZ', ALB: 'AL', MLT: 'MT',
  CYP: 'CY', MNE: 'ME', MKD: 'MK', LIE: 'LI', MON: 'MC', AND: 'AD',
};

/* Libellé normalisé : sans accents, minuscules, tirets remplacés par des espaces */
const normLabel = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[-_]/g, ' ').replace(/\s+/g, ' ').trim();

/* Code pays à 2 ou 3 lettres vers code à 2 lettres (null si inconnu) */
function toIso2(code) {
  const c = String(code ?? '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(c)) return c;
  return ISO3_TO_ISO2[c] || null;
}

/* « Filippo BARONCINI » devient « Filippo Baroncini » (les mots tout en majuscules sont recapitalisés) */
function prettyName(n) {
  return String(n).trim().replace(/\s+/g, ' ').split(' ').map(w => {
    const letters = w.replace(/[^\p{L}]/gu, '');
    if (letters.length > 1 && w === w.toUpperCase() && w !== w.toLowerCase()) {
      return w.toLowerCase().replace(/(^|[-'’])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
    }
    return w;
  }).join(' ');
}

/* Bloc de notes « (506 Un jour, 391 GC, ...) » vers { oneday, gc, tt, sprint, climber, hills } */
function parseStatsBlock(text) {
  const stats = { oneday: 0, gc: 0, tt: 0, sprint: 0, climber: 0, hills: 0 };
  const inner = String(text ?? '').replace(/^\s*\(/, '').replace(/\)\s*$/, '').trim();
  if (!inner) return { stats };
  for (const chunk of inner.split(',')) {
    const part = chunk.trim();
    if (!part) continue;
    let num, label;
    let m = part.match(/^(\d+)\s+(.+)$/);
    if (m) { num = m[1]; label = m[2]; }
    else {
      m = part.match(/^(.+?)\s+(\d+)$/);
      if (!m) return { error: `note illisible « ${part} »` };
      label = m[1]; num = m[2];
    }
    const key = STAT_ALIAS[normLabel(label)];
    if (!key) return { error: `compétence inconnue « ${label.trim()} »` };
    stats[key] = parseInt(num, 10);
  }
  return { stats };
}

/* Analyse d'une ligne. Renvoie { row } ou { error } */
function parseRiderLine(line) {
  const parts = line.split(';').map(s => s.trim());
  if (parts.length !== 6) {
    return { error: `6 champs attendus (Nom;PAYS;TEAM;spécialité;(Notes);rareté), ${parts.length} trouvé(s)` };
  }
  const [rawName, rawCountry, team, rawSpec, rawNotes, rawRar] = parts;
  if (!rawName) return { error: 'nom manquant' };

  let country = '';
  if (rawCountry) {
    country = toIso2(rawCountry);
    if (country === null) return { error: `pays inconnu « ${rawCountry} »` };
  }
  const specialty = SPECIALTY_ALIAS[normLabel(rawSpec)];
  if (!specialty) return { error: `spécialité inconnue « ${rawSpec} »` };
  const rarity = RARITY_ALIAS[normLabel(rawRar)];
  if (!rarity) return { error: `rareté inconnue « ${rawRar} » (commune, rare, ultra, légendaire, mythique)` };
  const parsed = parseStatsBlock(rawNotes);
  if (parsed.error) return { error: parsed.error };

  return { row: { name: prettyName(rawName), country, team, specialty, rarity, ...parsed.stats } };
}

/* Analyse d'un texte complet (une ligne par coureur).
   Renvoie { rows: [...], errors: [{ n, line, error }] } */
function parseRidersText(text) {
  const rows = [], errors = [];
  String(text ?? '').split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const res = parseRiderLine(line);
    if (res.error) errors.push({ n: i + 1, line, error: res.error });
    else rows.push(res.row);
  });
  return { rows, errors };
}

/* Résultats de course collés à la main : un coureur par ligne, avec ou sans numéro de place.
   Exemples : « 1. Tadej Pogačar », « 2 Jonas Vingegaard », « Remco Evenepoel » (place = numéro de ligne).
   Renvoie [{ position, rider_name }] limité au Top 30. */
function parsePastedResults(text) {
  const out = [];
  String(text ?? '').split('\n').map(l => l.trim()).filter(Boolean).forEach(line => {
    const m = line.match(/^(\d{1,3})\s*[.)\-:–]?\s+(.+)$/);
    const name = (m ? m[2] : line).trim();
    const position = m ? parseInt(m[1], 10) : out.length + 1;
    out.push({ position, rider_name: name });
  });
  return out.filter(r => r.position >= 1 && r.position <= MAX_POSITION).slice(0, MAX_POSITION);
}

/* =====================================================================
   PAGE : ADMIN (onglets « Général », « Boutique » et « Badges »)
   ===================================================================== */
const adminTabs = tab => `<div class="tabs">
  <a href="#/admin/general" class="${tab === 'general' ? 'on' : ''}">Général</a>
  <a href="#/admin/boutique" class="${tab === 'boutique' ? 'on' : ''}">Boutique</a>
  <a href="#/admin/cartes" class="${tab === 'cartes' ? 'on' : ''}">Cartes spéciales</a>
  <a href="#/admin/variantes" class="${tab === 'variantes' ? 'on' : ''}">Collections</a>
  <a href="#/admin/calendrier" class="${tab === 'calendrier' ? 'on' : ''}">Calendrier</a>
  <a href="#/admin/badges" class="${tab === 'badges' ? 'on' : ''}">Badges</a></div>`;

/* =====================================================================
   ADMIN > BADGES : succès (création, édition, activation, suppression)
   et badges UCI (attribution manuelle d'une période terminée, liste)
   ===================================================================== */
async function adminBadges() {
  let badges, ubRows, ridersAll;
  try {
    [badges, ubRows, ridersAll] = await Promise.all([
      q(sb.from('badges').select('*').order('created_at', { ascending: false })),
      fetchAll(() => sb.from('user_badges').select('badge_id').order('id')),
      fetchAll(() => sb.from('riders').select('id,team,country').order('id')),
    ]);
  } catch (e) {
    app.innerHTML = `<h1>Administration</h1>${adminTabs('badges')}
      <div class="panel"><b class="error">Tables des badges introuvables.</b>
      <p class="muted" style="margin:.4rem 0 0">Exécute migration_badges.sql dans Supabase (SQL Editor), puis recharge cette page. Détail : ${esc(e.message || e)}</p></div>`;
    return;
  }
  const counts = new Map();
  ubRows.forEach(u => counts.set(u.badge_id, (counts.get(u.badge_id) || 0) + 1));
  const teams = [...new Set(ridersAll.map(r => r.team).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const baseCountries = [...new Set(ridersAll.map(r => r.country).filter(Boolean))];

  app.innerHTML = `<h1>Administration</h1>${adminTabs('badges')}
    <div class="panel"><h2>Badges et succès</h2>
      <p class="muted">Les badges sont attribués automatiquement dès qu'un joueur remplit la condition (à chaque nouvelle carte obtenue, et à chaque connexion). Un badge obtenu n'est jamais retiré. Une équipe n'est comptée « complète » que si elle compte au moins ${TEAM_MIN} coureurs au catalogue.</p>
      <p class="btnrow"><button class="btn primary" id="bNew">Créer un badge</button>
        <button class="btn" id="bRecheck">Recalculer pour tous les joueurs</button></p>
      <div class="table-wrap"><table><thead><tr><th>Badge</th><th>Condition</th><th class="num">Débloqué par</th><th>Statut</th><th></th></tr></thead>
        <tbody id="bbody"></tbody></table></div></div>
    <div class="panel" id="uciPanel"><p class="muted">Chargement des badges UCI…</p></div>`;

  /* ----- Badges UCI : attribution manuelle et liste ----- */
  const drawUci = async () => {
    const box = $('#uciPanel');
    const uci = await loadUciBadges();
    if (uci.missing) {
      box.innerHTML = `<h2>Badges UCI</h2><p><b class="error">Table uci_badges introuvable.</b>
        <span class="muted"> Exécute migration_uci_badges.sql dans Supabase (SQL Editor), puis recharge cette page.</span></p>`;
      return;
    }
    const all = [...uci.byUser.values()].flat().sort((a, b) => +new Date(b.awarded_at) - +new Date(a.awarded_at));
    const names = uci.byUser.size ? await usernames([...uci.byUser.keys()]) : {};
    const prev = new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1);
    box.innerHTML = `<h2>Badges UCI (Leader du mois, Champion de l'année)</h2>
      <p class="muted">Attribués automatiquement par une tâche programmée : le dernier jour de chaque mois à 23h59 (heure de Paris) pour le Leader du mois, et le 31 décembre à 23h59 pour le Champion de l'année. Le classement d'une période = somme des points des équipes sur les courses terminées dont le départ tombe dans la période. Si tu valides une course après ce passage, utilise le bouton ci-dessous pour rattraper la période : les badges déjà décernés ne sont jamais dupliqués.</p>
      <div class="filters">
        <label>Badge<select id="uk"><option value="month">Leader UCI du mois</option><option value="year">Champion UCI de l'année</option></select></label>
        <label>Année<input id="uy" type="number" min="2020" max="2100" step="1" value="${prev.getFullYear()}" style="width:110px"></label>
        <label id="umw">Mois<select id="um">${MONTHS_FR.map((n, i) => `<option value="${i + 1}" ${i === prev.getMonth() ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
        <button class="btn primary" id="uGo">Attribuer maintenant</button>
      </div>
      <div class="table-wrap"><table><thead><tr><th>Badge</th><th>Joueur</th><th class="num">Points</th><th>Décerné le</th></tr></thead><tbody>
        ${all.length ? all.map(b => `<tr><td>${(UCI_TYPES[b.badge_type] || UCI_TYPES.monthly_uci_leader).emoji} <b>${esc(b.title)}</b></td>
          <td>${esc(names[b.user_id] || '?')}</td><td class="num">${b.points}</td><td>${fmtDate(b.awarded_at)}</td></tr>`).join('')
          : '<tr><td colspan="4" class="muted">Aucun badge UCI décerné pour le moment.</td></tr>'}
      </tbody></table></div>`;
    const syncKind = () => { $('#umw').style.display = $('#uk').value === 'month' ? '' : 'none'; };
    $('#uk').onchange = syncKind;
    syncKind();
    $('#uGo').onclick = async () => {
      const kind = $('#uk').value;
      const year = parseInt($('#uy').value, 10);
      const month = kind === 'month' ? parseInt($('#um').value, 10) : null;
      if (!Number.isInteger(year) || year < 2020 || year > 2100) return toast('Année invalide.', 'error');
      const label = kind === 'month' ? `${MONTHS_FR[month - 1]} ${year}` : `la saison ${year}`;
      if (!await confirmBox(`Attribuer le badge UCI de ${label} au(x) premier(s) du classement de cette période ?`, 'Attribuer')) return;
      const btn = $('#uGo'); btn.disabled = true;
      const r = await rpc('admin_award_uci_badges', { p_kind: kind, p_year: year, p_month: month });
      btn.disabled = false;
      if (!r.ok) return;
      toast(r.data > 0 ? `${r.data} badge${r.data > 1 ? 's' : ''} attribué${r.data > 1 ? 's' : ''}.` : 'Aucun nouveau badge : déjà attribué, ou personne n\'a de points sur cette période.', r.data > 0 ? 'ok' : '');
      drawUci();
    };
  };

  const drawList = () => {
    $('#bbody').innerHTML = badges.length ? badges.map(b => `<tr>
        <td><div class="row" style="flex-wrap:nowrap"><span class="bicon-sm" style="display:inline-grid;place-items:center;width:38px;height:38px;border-radius:50%;background:var(--yellow);border:2px solid var(--ink);font-size:20px;overflow:hidden;flex:none">${badgeIcon(b)}</span>
          <div><b>${esc(b.title)}</b><br><span class="muted">${esc(b.description)}</span></div></div></td>
        <td>${esc(criteriaText(b))}<br><span class="muted">${esc(BADGE_TYPES[b.criteria_type] || b.criteria_type)}</span></td>
        <td class="num">${counts.get(b.id) || 0}</td>
        <td><span class="pill ${b.is_active ? 'open' : ''}">${b.is_active ? 'Actif' : 'Désactivé'}</span></td>
        <td class="act">
          <button class="btn small" data-bedit="${b.id}">Éditer</button>
          <button class="btn small" data-btoggle="${b.id}">${b.is_active ? 'Désactiver' : 'Activer'}</button>
          <button class="btn small danger" data-bdel="${b.id}">Supprimer</button></td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">Aucun badge pour le moment.</td></tr>';
  };
  const reload = async () => {
    [badges, ubRows] = await Promise.all([
      q(sb.from('badges').select('*').order('created_at', { ascending: false })),
      fetchAll(() => sb.from('user_badges').select('badge_id').order('id')),
    ]);
    counts.clear();
    ubRows.forEach(u => counts.set(u.badge_id, (counts.get(u.badge_id) || 0) + 1));
    drawList();
  };

  /* Création / édition d'un badge (b = null pour une création) */
  const editBadge = b => {
    const countries = [...new Set([...baseCountries, ...(b?.criteria_type === 'nation' && b.criteria_target ? [b.criteria_target] : [])])]
      .sort((x, y) => countryName(x).localeCompare(countryName(y)));
    let curTarget = b?.criteria_target || '';
    const m = openModal(`<h3>${b ? 'Modifier' : 'Créer'} un badge</h3>
      <form id="bf" class="rform">
        <label>Titre<input name="title" required maxlength="60" value="${esc(b?.title || '')}"></label>
        <label>Description (200 caractères maximum)<textarea name="desc" maxlength="200" style="min-height:60px">${esc(b?.description || '')}</textarea></label>
        <div class="formgrid">
          <label>Icône (emoji)<input name="icon" maxlength="8" value="${esc(b?.icon || '🏅')}"></label>
          <label>Image (optionnel : https://… ou img/badges/…)<input name="iconurl" maxlength="500" placeholder="img/badges/mon-badge.png" value="${esc(b?.icon_url || '')}"></label>
        </div>
        <label>Type de tâche<select name="type">${Object.entries(BADGE_TYPES).map(([k, l]) => `<option value="${k}" ${b?.criteria_type === k ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <div id="tgt"></div>
        <label>Quantité requise<input name="value" type="number" min="1" max="100000" step="1" required value="${b ? b.criteria_value : 10}"></label>
        <p class="muted" id="vhint" style="margin:0"></p>
        <p id="berr" class="error" role="alert"></p>
        <div class="row"><button type="button" class="btn" data-x>Annuler</button><button type="submit" class="btn primary">${b ? 'Enregistrer' : 'Créer le badge'}</button></div>
      </form>`);
    const f = $('#bf', m.box);

    const updateValue = () => {
      const type = f.elements['type'].value;
      const v = f.elements['value'];
      const fixed = type === 'team_complete' && curTarget !== '';
      v.disabled = fixed;
      if (fixed) v.value = 1;
      $('#vhint', m.box).textContent = {
        cards_total: 'Nombre total de cartes possédées, doublons compris.',
        riders_distinct: 'Nombre de coureurs différents possédés.',
        nation: 'Nombre de coureurs différents de cette nation.',
        rarity: 'Nombre de coureurs différents de cette rareté.',
        team_complete: fixed
          ? 'Le classeur de cette équipe doit être complet à 100 %.'
          : `Nombre d'équipes complètes à 100 % (équipes d'au moins ${TEAM_MIN} coureurs).`,
      }[type] || '';
    };
    const renderTarget = () => {
      const type = f.elements['type'].value;
      let html = '';
      if (type === 'nation') {
        html = countries.length
          ? `<label>Nation<select name="target">${countries.map(c => `<option value="${esc(c)}" ${c === curTarget ? 'selected' : ''}>${flag(c)} ${esc(countryName(c))}</option>`).join('')}</select></label>`
          : '<p class="error">Aucun coureur avec un pays dans le catalogue.</p>';
      } else if (type === 'rarity') {
        html = `<label>Rareté<select name="target">${RARITY_ORDER.map(r => `<option value="${r}" ${r === curTarget ? 'selected' : ''}>${RARITY[r].label}</option>`).join('')}</select></label>`;
      } else if (type === 'team_complete') {
        html = `<label>Équipe<select name="target"><option value="">N'importe quelle équipe (compter les équipes complètes)</option>${teams.map(t => `<option value="${esc(t)}" ${t === curTarget ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>`;
      }
      $('#tgt', m.box).innerHTML = html;
      const sel = f.elements['target'];
      if (sel) { curTarget = sel.value; sel.onchange = () => { curTarget = sel.value; updateValue(); }; }
      else curTarget = '';
      updateValue();
    };
    f.elements['type'].onchange = () => { curTarget = ''; renderTarget(); };
    renderTarget();
    $('[data-x]', m.box).onclick = m.close;

    f.onsubmit = async e => {
      e.preventDefault();
      const err = $('#berr', m.box); err.textContent = '';
      const title = f.elements['title'].value.trim().replace(/\s+/g, ' ');
      if (!title) { err.textContent = 'Le titre est obligatoire.'; return; }
      const type = f.elements['type'].value;
      let target = '';
      if (type === 'nation' || type === 'rarity' || type === 'team_complete') target = f.elements['target'] ? f.elements['target'].value : '';
      if ((type === 'nation' || type === 'rarity') && !target) { err.textContent = 'Choisis une cible pour ce type de tâche.'; return; }
      const fixed = type === 'team_complete' && target !== '';
      const value = fixed ? 1 : Number(f.elements['value'].value);
      if (!Number.isInteger(value) || value < 1 || value > 100000) { err.textContent = 'Quantité invalide (entier de 1 à 100 000).'; return; }
      const iconUrl = f.elements['iconurl'].value.trim();
      if (iconUrl && !/^(https:\/\/|img\/)/.test(iconUrl)) { err.textContent = 'L\'image doit commencer par https:// ou img/.'; return; }
      const payload = {
        title,
        description: f.elements['desc'].value.trim(),
        icon: f.elements['icon'].value.trim() || '🏅',
        icon_url: iconUrl || null,
        criteria_type: type,
        criteria_target: target,
        criteria_value: value,
        is_active: b ? b.is_active : true,
      };
      const btn = $('[type="submit"]', f); btn.disabled = true;
      const { error } = b
        ? await sb.from('badges').update(payload).eq('id', b.id)
        : await sb.from('badges').insert(payload);
      btn.disabled = false;
      if (error) {
        err.textContent = /duplicate|unique/i.test(error.message) ? 'Un badge porte déjà ce titre.' : error.message;
        return;
      }
      m.close();
      const r = await rpc('admin_recheck_badges');
      toast(b ? 'Badge modifié.' : 'Badge créé.' + (r.ok ? ` ${r.data} attribution${r.data > 1 ? 's' : ''} immédiate${r.data > 1 ? 's' : ''}.` : ''), 'ok');
      reload();
    };
  };

  $('#bNew').onclick = () => editBadge(null);
  $('#bRecheck').onclick = async () => {
    const btn = $('#bRecheck'); btn.disabled = true;
    const r = await rpc('admin_recheck_badges');
    btn.disabled = false;
    if (r.ok) { toast(`${r.data} nouvelle${r.data > 1 ? 's' : ''} attribution${r.data > 1 ? 's' : ''}.`, 'ok'); reload(); }
  };
  $('#bbody').onclick = async e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const id = btn.dataset.bedit || btn.dataset.btoggle || btn.dataset.bdel;
    const b = badges.find(x => x.id === id);
    if (!b) return;
    if (btn.dataset.bedit) return editBadge(b);
    if (btn.dataset.btoggle) {
      const { error } = await sb.from('badges').update({ is_active: !b.is_active }).eq('id', b.id);
      if (error) return toast(error.message, 'error');
      toast(b.is_active ? 'Badge désactivé.' : 'Badge activé.', 'ok');
      if (!b.is_active) await rpc('admin_recheck_badges');
      return reload();
    }
    if (btn.dataset.bdel) {
      const n = counts.get(b.id) || 0;
      if (!await confirmBox(`Supprimer définitivement le badge « ${b.title} » ?${n ? ` Il disparaîtra aussi des ${n} joueur${n > 1 ? 's' : ''} qui l'ont obtenu.` : ''}`, 'Supprimer')) return;
      const { error } = await sb.from('badges').delete().eq('id', b.id);
      if (error) return toast(error.message, 'error');
      toast('Badge supprimé.', 'ok');
      reload();
    }
  };

  drawList();
  drawUci();
}

/* =====================================================================
   ADMIN > BOUTIQUE : cartes en vente directe et boosters éphémères
   ===================================================================== */
async function adminShop() {
  await loadVariants();
  let ridersAll, offers, ephs;
  try {
    [ridersAll, offers, ephs] = await Promise.all([
      fetchAll(() => sb.from('riders').select('id,name,rarity,team,country').order('name').order('id')),
      q(sb.from('shop_cards').select('id,rider_id,price,stock,is_active,created_at,riders(id,name,rarity,team,country)').order('created_at', { ascending: false })),
      q(sb.from('ephemeral_boosters').select('*').order('start_date', { ascending: false })),
    ]);
  } catch (e) {
    app.innerHTML = `<h1>Administration</h1>${adminTabs('boutique')}
      <div class="panel"><b class="error">Tables de la boutique introuvables.</b>
      <p class="muted" style="margin:.4rem 0 0">Exécute migration_shop.sql dans Supabase (SQL Editor), puis recharge cette page. Détail : ${esc(e.message || e)}</p></div>`;
    return;
  }
  const ridersById = new Map(ridersAll.map(r => [r.id, r]));
  let picked = null;                           // coureur choisi pour une nouvelle offre

  app.innerHTML = `<h1>Administration</h1>${adminTabs('boutique')}

    <div class="panel"><h2>Cartes en vente directe</h2>
      <p class="muted">Choisis un coureur du catalogue, fixe son prix et publie l'offre : elle apparaît dans « Offres spéciales » de la Boutique. Chaque achat crée un nouvel exemplaire dans la collection du joueur. Laisse le stock vide pour une vente illimitée.</p>
      <label>Rechercher un coureur (nom ou équipe)<input id="sq2" placeholder="Ex. Pogačar ou UAE" autocomplete="off"></label>
      <select id="ssel" size="6" style="width:100%;margin-top:.5rem" aria-label="Liste des coureurs"></select>
      <p class="muted" id="spick" style="margin:.4rem 0 0">Aucun coureur sélectionné.</p>
      <div class="filters">
        <label>Prix (pièces)<input type="number" id="sprice" min="1" max="1000000" step="1" inputmode="numeric" style="width:140px"></label>
        <label>Stock (optionnel)<input type="number" id="sstock" min="1" step="1" inputmode="numeric" placeholder="Illimité" style="width:140px"></label>
        <button class="btn primary" id="sPub">Publier l'offre</button>
      </div>
      <div class="table-wrap"><table><thead><tr><th>Coureur</th><th>Rareté</th><th class="num">Prix</th><th class="num">Stock</th><th>Statut</th><th></th></tr></thead>
        <tbody id="sbody"></tbody></table></div></div>

    <div class="panel"><h2>Boosters éphémères</h2>
      <p class="muted">Des boosters à durée limitée, avec leur propre visuel, prix et composition (probabilités par rareté, garantie, pool de coureurs). Ils apparaissent dans la Boutique entre leur date de début et leur date de fin, et s'ouvrent à l'achat.</p>
      <p><button class="btn primary" id="eNew">Créer un booster éphémère</button></p>
      <div class="table-wrap"><table><thead><tr><th>Booster</th><th class="num">Prix</th><th>Période</th><th>Pool</th><th>Statut</th><th></th></tr></thead>
        <tbody id="ebody"></tbody></table></div></div>`;

  /* ----- Cartes en vente directe ----- */
  const drawPickList = () => {
    const fq = nameKey($('#sq2').value);
    const list = ridersAll.filter(r => !fq || nameKey(r.name).includes(fq) || nameKey(r.team).includes(fq));
    const part = list.slice(0, 200);
    $('#ssel').innerHTML = part.length
      ? part.map(r => `<option value="${r.id}" ${picked && picked.id === r.id ? 'selected' : ''}>${esc(r.name)} · ${RARITY[r.rarity].label}${r.team ? ' · ' + esc(r.team) : ''}</option>`).join('')
      : '<option value="" disabled>Aucun coureur ne correspond</option>';
    if (list.length > part.length) {
      $('#ssel').insertAdjacentHTML('beforeend', `<option value="" disabled>… ${list.length - part.length} autre(s) : affine la recherche</option>`);
    }
  };
  const drawOffers = () => {
    $('#sbody').innerHTML = offers.length ? offers.map(o => {
      const r = o.riders || ridersById.get(o.rider_id);
      return `<tr>
        <td>${r ? `${flag(r.country)} <b>${esc(r.name)}</b>` : '?'}</td>
        <td>${r ? RARITY[r.rarity].label : ''}</td>
        <td class="num">${coin(o.price)}</td>
        <td class="num">${o.stock === null ? '∞' : o.stock}</td>
        <td><span class="pill ${o.is_active ? 'open' : ''}">${o.is_active ? 'En vente' : 'Retirée'}</span></td>
        <td class="act">
          <button class="btn small" data-sedit="${o.id}">Modifier</button>
          <button class="btn small" data-stoggle="${o.id}">${o.is_active ? 'Retirer' : 'Republier'}</button>
          <button class="btn small danger" data-sdel="${o.id}">Supprimer</button></td></tr>`;
    }).join('') : '<tr><td colspan="6" class="muted">Aucune offre pour le moment.</td></tr>';
  };
  const reloadOffers = async () => {
    offers = await q(sb.from('shop_cards').select('id,rider_id,price,stock,is_active,created_at,riders(id,name,rarity,team,country)').order('created_at', { ascending: false }));
    drawOffers();
  };
  const readPosInt = (id, { allowEmpty = false, max = 1000000 } = {}) => {
    const raw = $(id).value.trim();
    if (raw === '') return allowEmpty ? null : NaN;
    const v = Number(raw);
    return Number.isInteger(v) && v >= 1 && v <= max ? v : NaN;
  };

  $('#sq2').oninput = drawPickList;
  $('#ssel').onchange = () => {
    picked = ridersById.get(+$('#ssel').value) || null;
    $('#spick').textContent = picked ? `Coureur sélectionné : ${picked.name} (${RARITY[picked.rarity].label})` : 'Aucun coureur sélectionné.';
  };
  $('#sPub').onclick = async () => {
    if (!picked) return toast('Choisis d\'abord un coureur dans la liste.', 'error');
    const price = readPosInt('#sprice');
    if (Number.isNaN(price)) return toast('Prix : un nombre entier de pièces (1 à 1 000 000).', 'error');
    const stock = readPosInt('#sstock', { allowEmpty: true });
    if (Number.isNaN(stock)) return toast('Stock : un nombre entier supérieur à 0, ou laisse vide.', 'error');
    const btn = $('#sPub'); btn.disabled = true;
    const { error } = await sb.from('shop_cards').insert({ rider_id: picked.id, price, stock });
    btn.disabled = false;
    if (error) {
      return toast(/duplicate|unique/i.test(error.message) ? 'Ce coureur est déjà en vente : modifie l\'offre existante.' : error.message, 'error');
    }
    toast(`${picked.name} est en vente pour ${price} pièces.`, 'ok');
    $('#sprice').value = ''; $('#sstock').value = '';
    await reloadOffers();
  };
  $('#sbody').onclick = async e => {
    const b = e.target.closest('button');
    if (!b) return;
    const id = b.dataset.sedit || b.dataset.stoggle || b.dataset.sdel;
    const o = offers.find(x => x.id === id);
    if (!o) return;
    const r = o.riders || ridersById.get(o.rider_id);

    if (b.dataset.stoggle) {
      const { error } = await sb.from('shop_cards').update({ is_active: !o.is_active }).eq('id', o.id);
      if (error) return toast(/duplicate|unique/i.test(error.message) ? 'Une autre offre active existe déjà pour ce coureur.' : error.message, 'error');
      toast(o.is_active ? 'Offre retirée du marché.' : 'Offre republiée.', 'ok');
      return reloadOffers();
    }
    if (b.dataset.sdel) {
      if (!await confirmBox(`Supprimer définitivement l'offre de ${r ? r.name : 'ce coureur'} ?`, 'Supprimer')) return;
      const { error } = await sb.from('shop_cards').delete().eq('id', o.id);
      if (error) return toast(error.message, 'error');
      toast('Offre supprimée.', 'ok');
      return reloadOffers();
    }
    if (b.dataset.sedit) {
      const m = openModal(`<h3>Modifier l'offre : ${esc(r ? r.name : '')}</h3>
        <form id="sf" class="rform">
          <label>Prix (pièces)<input name="price" type="number" min="1" max="1000000" step="1" required value="${o.price}"></label>
          <label>Stock (vide = illimité)<input name="stock" type="number" min="0" step="1" value="${o.stock === null ? '' : o.stock}" placeholder="Illimité"></label>
          <p id="serr" class="error" role="alert"></p>
          <div class="row"><button type="button" class="btn" data-x>Annuler</button><button type="submit" class="btn primary">Enregistrer</button></div>
        </form>`);
      $('[data-x]', m.box).onclick = m.close;
      $('#sf', m.box).onsubmit = async ev => {
        ev.preventDefault();
        const f = ev.target, err = $('#serr', m.box); err.textContent = '';
        const price = Number(f.elements['price'].value);
        const rawStock = f.elements['stock'].value.trim();
        const stock = rawStock === '' ? null : Number(rawStock);
        if (!Number.isInteger(price) || price < 1 || price > 1000000) { err.textContent = 'Prix invalide (entier de 1 à 1 000 000).'; return; }
        if (stock !== null && (!Number.isInteger(stock) || stock < 0)) { err.textContent = 'Stock invalide (entier positif ou vide).'; return; }
        const { error } = await sb.from('shop_cards').update({ price, stock }).eq('id', o.id);
        if (error) { err.textContent = error.message; return; }
        m.close();
        toast('Offre modifiée.', 'ok');
        reloadOffers();
      };
    }
  };

  /* ----- Boosters éphémères ----- */
  const ephStatus = b => {
    const now = Date.now();
    if (!b.is_active) return { label: 'Désactivé', cls: 'pill' };
    if (now < +new Date(b.start_date)) return { label: 'Programmé', cls: 'pill soon' };
    if (now < +new Date(b.end_date)) return { label: 'En cours', cls: 'pill open' };
    return { label: 'Terminé', cls: 'pill finished' };
  };
  const drawEph = () => {
    $('#ebody').innerHTML = ephs.length ? ephs.map(b => {
      const st = ephStatus(b), pool = ephPoolSize(b);
      return `<tr>
        <td><b>${esc(b.name)}</b><br><span class="muted">${b.composition_json?.cards || 5} cartes</span></td>
        <td class="num">${coin(b.price)}</td>
        <td>${fmtDate(b.start_date)}<br>→ ${fmtDate(b.end_date)}</td>
        <td>${pool ? `${pool} coureur${pool > 1 ? 's' : ''}` : 'Tout le catalogue'}</td>
        <td><span class="${st.cls}">${st.label}</span></td>
        <td class="act">
          <button class="btn small" data-eedit="${b.id}">Éditer</button>
          <button class="btn small" data-etoggle="${b.id}">${b.is_active ? 'Désactiver' : 'Activer'}</button>
          <button class="btn small danger" data-edel="${b.id}">Supprimer</button></td></tr>`;
    }).join('') : '<tr><td colspan="6" class="muted">Aucun booster éphémère pour le moment.</td></tr>';
  };
  const reloadEph = async () => {
    ephs = await q(sb.from('ephemeral_boosters').select('*').order('start_date', { ascending: false }));
    drawEph();
  };

  /* Création / édition d'un booster éphémère (b = null pour une création) */
  const editEph = b => {
    const comp = b?.composition_json || {};
    const w0 = comp.weights || { common: 70, rare: 25, ultra: 5 };
    const pool = new Set((Array.isArray(comp.rider_ids) ? comp.rider_ids : []).map(Number));
    const now = new Date();
    const startV = toLocalInput(b ? b.start_date : now);
    const endV = toLocalInput(b ? b.end_date : new Date(now.getTime() + 7 * 864e5));

    const m = openModal(`<h3>${b ? 'Modifier' : 'Créer'} un booster éphémère</h3>
      <form id="ef" class="rform">
        <div class="formgrid">
          <label>Nom<input name="name" required maxlength="60" value="${esc(b?.name || '')}"></label>
          <label>Prix (pièces)<input name="price" type="number" min="1" max="1000000" step="1" required value="${b ? b.price : 500}"></label>
          <label>Début de la vente<input name="start" type="datetime-local" required value="${startV}"></label>
          <label>Fin de la vente<input name="end" type="datetime-local" required value="${endV}"></label>
          <label>Nombre de cartes (1 à 10)<input name="cards" type="number" min="1" max="10" step="1" required value="${comp.cards || 5}"></label>
          <label>Visuel (URL https:// ou chemin img/...)<input name="image" maxlength="500" placeholder="https://... ou img/shop/mon-booster.png" value="${esc(b?.image_url || '')}"></label>
        </div>
                <div class="formgrid">
          <label>Variante des cartes (optionnel)<select name="variant"><option value="">Aucune</option>${[...state.variants.values()].filter(v => v.is_active || v.key === b?.variant).map(v => `<option value="${esc(v.key)}" ${b?.variant === v.key ? 'selected' : ''}>${esc(v.icon)} ${esc(v.label)}</option>`).join('')}</select></label>
          <label>Chance de variante par carte (%)<input name="vpct" type="number" min="0" max="100" step="0.5" value="${b?.variant_pct ?? 100}"></label>
        </div>
        <p class="muted" style="margin:0">Avec une variante : si le pool est vide, seuls les coureurs de la variante peuvent sortir. Chaque carte tirée a cette chance d'être en version variante (100 % = toutes).</p>
        <label>Description (500 caractères maximum)<textarea name="desc" maxlength="500" style="min-height:70px">${esc(b?.description || '')}</textarea></label>

        <fieldset class="stats-edit weights"><legend>Probabilités par rareté (poids relatifs, par carte)</legend>
          ${RARITY_ORDER.map(r => `<label>${RARITY[r].label}<input type="number" min="0" step="any" name="w_${r}" value="${Number(w0[r]) || 0}"></label>`).join('')}
        </fieldset>
        <p class="muted" id="eodds" style="margin:0"></p>

        <div class="formgrid">
          <label>Garantie de rareté<select name="grar"><option value="">Aucune</option>${RARITY_ORDER.slice(1).map(r => `<option value="${r}" ${comp.guarantee?.rarity === r ? 'selected' : ''}>${RARITY[r].label} ou mieux</option>`).join('')}</select></label>
          <label>Nombre de cartes garanties<input name="gcount" type="number" min="0" max="10" step="1" value="${comp.guarantee?.count || 0}"></label>
        </div>

        <fieldset class="stats-edit" style="display:block"><legend>Pool de coureurs (vide = tout le catalogue)</legend>
          <label>Rechercher un coureur (nom ou équipe)<input id="pq" placeholder="Ex. Pogačar ou UAE" autocomplete="off"></label>
          <select id="plist" multiple size="6" style="width:100%;margin-top:.4rem" aria-label="Coureurs disponibles"></select>
          <div class="btnrow">
            <button type="button" class="btn small" id="padd">Ajouter la sélection</button>
            <button type="button" class="btn small" id="paddall">Ajouter tous les résultats de la recherche</button>
            <button type="button" class="btn small danger" id="pclear">Vider le pool</button>
          </div>
          <p class="muted" id="pcount" style="margin:0 0 .4rem"></p>
          <div class="chips" id="pchips"></div>
        </fieldset>

        <p id="eerr" class="error" role="alert"></p>
        <div class="row"><button type="button" class="btn" data-x>Annuler</button><button type="submit" class="btn primary">${b ? 'Enregistrer' : 'Créer le booster'}</button></div>
      </form>`, { wide: true });

    const f = $('#ef', m.box);
    const filtered = () => {
      const fq = nameKey($('#pq', m.box).value);
      return ridersAll.filter(r => !pool.has(r.id) && (!fq || nameKey(r.name).includes(fq) || nameKey(r.team).includes(fq)));
    };
    const drawPool = () => {
      const list = filtered();
      $('#plist', m.box).innerHTML = list.length
        ? list.slice(0, 300).map(r => `<option value="${r.id}">${esc(r.name)} · ${RARITY[r.rarity].label}${r.team ? ' · ' + esc(r.team) : ''}</option>`).join('')
        : '<option value="" disabled>Aucun coureur ne correspond</option>';
      $('#pcount', m.box).textContent = pool.size
        ? `${pool.size} coureur${pool.size > 1 ? 's' : ''} dans le pool.`
        : 'Pool vide : les cartes seront tirées dans tout le catalogue.';
      const ids = [...pool];
      $('#pchips', m.box).innerHTML = ids.slice(0, 80).map(id => {
        const r = ridersById.get(id);
        return `<span class="chip">${esc(r ? r.name : '#' + id)}<button type="button" data-rm="${id}" aria-label="Retirer">×</button></span>`;
      }).join('') + (ids.length > 80 ? `<span class="muted">… et ${ids.length - 80} autre(s)</span>` : '');
    };
    const readComp = () => {
      const weights = {};
      RARITY_ORDER.forEach(r => { weights[r] = Math.max(0, Number(f.elements['w_' + r].value) || 0); });
      const comp2 = { cards: parseInt(f.elements['cards'].value, 10) || 0, weights, rider_ids: [...pool] };
      const gr = f.elements['grar'].value, gc = parseInt(f.elements['gcount'].value, 10) || 0;
      if (gr && gc > 0) comp2.guarantee = { rarity: gr, count: gc };
      return comp2;
    };
    const drawOdds = () => {
      const odds = compOdds(readComp());
      $('#eodds', m.box).textContent = odds.length
        ? 'Probabilités par carte : ' + odds.map(o => `${RARITY[o.rarity].label} ${fmtPct2(o.pct)}`).join(' · ')
        : 'Renseigne au moins un poids supérieur à 0.';
    };
    RARITY_ORDER.forEach(r => { f.elements['w_' + r].oninput = drawOdds; });
    drawPool(); drawOdds();

    $('#pq', m.box).oninput = drawPool;
    $('#padd', m.box).onclick = () => {
      [...$('#plist', m.box).selectedOptions].forEach(o => { if (o.value) pool.add(+o.value); });
      drawPool();
    };
    $('#paddall', m.box).onclick = () => {
      if (!$('#pq', m.box).value.trim()) return toast('Tape d\'abord une recherche (nom ou équipe) avant d\'ajouter tous les résultats.', 'error');
      filtered().forEach(r => pool.add(r.id));
      drawPool();
    };
    $('#pclear', m.box).onclick = () => { pool.clear(); drawPool(); };
    $('#pchips', m.box).onclick = e => {
      const rm = e.target.closest('[data-rm]');
      if (!rm) return;
      pool.delete(+rm.dataset.rm);
      drawPool();
    };
    $('[data-x]', m.box).onclick = m.close;

    f.onsubmit = async e => {
      e.preventDefault();
      const err = $('#eerr', m.box); err.textContent = '';
      const name = f.elements['name'].value.trim().replace(/\s+/g, ' ');
      if (!name) { err.textContent = 'Le nom est obligatoire.'; return; }
      const price = Number(f.elements['price'].value);
      if (!Number.isInteger(price) || price < 1 || price > 1000000) { err.textContent = 'Prix invalide (entier de 1 à 1 000 000).'; return; }
      const start = new Date(f.elements['start'].value), end = new Date(f.elements['end'].value);
      if (isNaN(start) || isNaN(end)) { err.textContent = 'Dates invalides.'; return; }
      if (end <= start) { err.textContent = 'La date de fin doit être après la date de début.'; return; }
      const image = f.elements['image'].value.trim();
      if (image && !/^(https:\/\/|img\/)/.test(image)) { err.textContent = 'Le visuel doit commencer par https:// ou img/.'; return; }
      const composition = readComp();
      if (composition.cards < 1 || composition.cards > 10) { err.textContent = 'Un booster contient de 1 à 10 cartes.'; return; }
      if (!compOdds(composition).length) { err.textContent = 'Renseigne au moins une probabilité de rareté supérieure à 0.'; return; }
      if (composition.guarantee && composition.guarantee.count > composition.cards) { err.textContent = 'Le nombre de cartes garanties dépasse la taille du booster.'; return; }

      const payload = {
        name,
        description: f.elements['desc'].value.trim(),
        price,
        image_url: image || null,
        start_date: start.toISOString(),
        end_date: end.toISOString(),
        composition_json: composition,
        variant: f.elements['variant'].value || null,
        variant_pct: f.elements['variant'].value ? Math.min(100, Math.max(0, Number(f.elements['vpct'].value) || 0)) : 0,
        is_active: b ? b.is_active : true,
      };
      const btn = $('[type="submit"]', f); btn.disabled = true;
      const { error } = b
        ? await sb.from('ephemeral_boosters').update(payload).eq('id', b.id)
        : await sb.from('ephemeral_boosters').insert(payload);
      btn.disabled = false;
      if (error) { err.textContent = error.message; return; }
      m.close();
      toast(b ? 'Booster modifié.' : 'Booster créé.', 'ok');
      reloadEph();
    };
  };

  $('#eNew').onclick = () => editEph(null);
  $('#ebody').onclick = async e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const id = btn.dataset.eedit || btn.dataset.etoggle || btn.dataset.edel;
    const b = ephs.find(x => x.id === id);
    if (!b) return;
    if (btn.dataset.eedit) return editEph(b);
    if (btn.dataset.etoggle) {
      const { error } = await sb.from('ephemeral_boosters').update({ is_active: !b.is_active }).eq('id', b.id);
      if (error) return toast(error.message, 'error');
      toast(b.is_active ? 'Booster désactivé.' : 'Booster activé.', 'ok');
      return reloadEph();
    }
    if (btn.dataset.edel) {
      if (!await confirmBox(`Supprimer définitivement le booster « ${b.name} » ?`, 'Supprimer')) return;
      const { error } = await sb.from('ephemeral_boosters').delete().eq('id', b.id);
      if (error) return toast(error.message, 'error');
      toast('Booster supprimé.', 'ok');
      reloadEph();
    }
  };

  drawPickList(); drawOffers(); drawEph();
}

async function pageAdmin(tab = 'general') {
  if (!state.profile.is_admin) { app.innerHTML = '<p class="error">Accès réservé.</p>'; return; }
  if (tab === 'boutique') return adminShop();
  if (tab === 'badges') return adminBadges();
  if (tab === 'variantes') return adminVariants();
  if (tab === 'cartes') return adminSpecialCards();
  if (tab === 'calendrier') return adminAdvent();

  const [races, ridersInit, playersInit] = await Promise.all([
    q(sb.from('races').select('*').eq('status', 'upcoming').order('start_at')),
    fetchAll(() => sb.from('riders').select('*').order('name').order('id')),
    fetchAll(() => sb.from('public_profiles').select('id,username').order('username').order('id')),
  ]);
  let riders = ridersInit;
  const players = playersInit;
  let riderByKey = new Map();        // clé de rapprochement -> coureurs du catalogue
  let top30 = [];                    // classement à valider : [{ position, rider_name }]
  let shown = 50;
  let picked = null;                 // joueur choisi pour le cadeau de boosters
  const rarityOptions = RARITY_ORDER.map(r => `<option value="${r}">${RARITY[r].label}</option>`).join('');
  const raceOptionsHTML = () => races.length
    ? races.map(r => `<option value="${r.id}">${esc(r.name)} (${fmtDate(r.start_at)}) · ${TIERS[tierOf(r)].label} ${fmtMult(courseMult(r))}</option>`).join('')
    : '<option value="">Aucune course à venir</option>';

  app.innerHTML = `<h1>Administration</h1>${adminTabs('general')}

    <div class="panel"><h2>Validation de course</h2>
      <p class="muted">1. Choisis la course et colle le lien de sa page de résultats sur firstcycling.com. 2. Clique sur « Récupérer les résultats de la course » et vérifie le Top ${MAX_POSITION} (tu peux corriger un nom). 3. Clique sur « Valider et calculer les scores » : les points (multipliés par le coefficient de prestige de la course) et les pièces sont crédités aux joueurs, le classement officiel est enregistré et la course passe en « Terminée ». Les coureurs absents de ton catalogue ne rapportent rien mais restent dans le classement affiché. Action définitive.</p>
      <label>Course<select id="vr">${raceOptionsHTML()}</select></label>
      <label style="margin-top:.6rem">Lien de la page de résultats (firstcycling.com)<input id="vurl" type="url" placeholder="https://firstcycling.com/..." autocomplete="off"></label>
      <p style="margin-top:.8rem"><button class="btn" id="vFetch">Récupérer les résultats de la course</button></p>
      <p id="vStatus" class="muted" role="status"></p>
      <details id="vManualBox"><summary><b>Saisie manuelle (secours)</b></summary>
        <p class="muted" style="margin-top:.6rem">Colle un coureur par ligne, dans l'ordre d'arrivée, avec ou sans numéro de place. Exemple : <code>1. Tadej Pogačar</code></p>
        <textarea id="vPaste" style="min-height:140px" placeholder="1. Tadej Pogačar&#10;2. Mathieu van der Poel&#10;3. Wout van Aert"></textarea>
        <p><button class="btn small" id="vPasteBtn">Utiliser ces résultats</button></p>
      </details>
      <div id="vTable" class="table-wrap" style="margin-top:.8rem"></div>
      <p id="vSummary" class="muted" style="margin-top:.6rem"></p>
      <p><button class="btn primary" id="vBtn" disabled>Valider et calculer les scores</button></p></div>

    <div class="panel"><h2>Prestige des courses</h2>
       <p class="muted">Le coefficient multiplie tous les points d'une course : ${Object.values(TIERS).map(t => `${t.label} (${t.long}) ${fmtMult(t.mult)}`).join(' ; ')}. Règle-le avant la validation : il est figé ensuite. Vérifie surtout les courses reclassées automatiquement.</p>
      <div class="table-wrap"><table><thead><tr><th>Course</th><th>Date</th><th>Catégorie</th><th>Prestige</th></tr></thead><tbody>
        ${races.length ? races.map(r => `<tr><td><b>${esc(r.name)}</b></td><td>${fmtDate(r.start_at)}</td><td>${esc(r.category || '–')}</td>
          <td><select data-tier="${r.id}" aria-label="Prestige de ${esc(r.name)}">${[1, 2, 3, 4].map(t => `<option value="${t}" ${tierOf(r) === t ? 'selected' : ''}>${TIERS[t].label} · ${esc(TIERS[t].long)} (${fmtMult(TIERS[t].mult)})</option>`).join('')}</select></td></tr>`).join('')
          : '<tr><td colspan="4" class="muted">Aucune course à venir.</td></tr>'}
      </tbody></table></div></div>

    <div class="panel"><h2>Offrir des boosters</h2>
      <p class="muted">Envoie des boosters à un joueur ou à toute la communauté. Le joueur reçoit un message dans sa messagerie avec un bouton « Réclamer mes boosters » (ou les boosters sont crédités tout de suite si tu coches la case correspondante). Les boosters offerts vont dans son stock et s'ouvrent gratuitement.</p>
      <label style="display:flex;gap:.5rem;align-items:center;font-size:15px">
        <input type="checkbox" id="gAll"> Distribuer à tous les joueurs (${players.length} joueur${players.length > 1 ? 's' : ''})
      </label>
      <div id="gWho" style="margin-top:.8rem">
        <label>Rechercher un joueur (pseudo)<input id="gq" placeholder="Tape un pseudo" autocomplete="off"></label>
        <select id="gsel" size="6" style="width:100%;margin-top:.5rem" aria-label="Liste des joueurs"></select>
        <p class="muted" id="gpicked" style="margin:.4rem 0 0">Aucun joueur sélectionné.</p>
      </div>
      <div class="filters">
        <label>Nombre de boosters<input type="number" id="gBronze" min="0" max="100" step="1" value="0" inputmode="numeric" style="width:120px"></label>
        <input type="hidden" id="gSilver" value="0"><input type="hidden" id="gGold" value="0">
      </div>
      <label>Message personnalisé (optionnel, 500 caractères maximum)
        <textarea id="gmsg" maxlength="500" style="min-height:80px" placeholder="Ex. Merci d'être là pour le lancement !"></textarea>
      </label>
      <label style="display:flex;gap:.5rem;align-items:center;font-size:15px;margin-top:.6rem">
        <input type="checkbox" id="gDirect"> Créditer directement les boosters (sans bouton « Réclamer »)
      </label>
      <p style="margin-top:.8rem"><button class="btn primary" id="gBtn">Envoyer le cadeau</button></p></div>

    <div class="panel"><h2>Ajouter des courses</h2>
     <p class="muted">Une course par ligne, format : <code>Nom;Catégorie;AAAA-MM-JJ HH:MM;Prestige</code> (heure de départ de ton fuseau). Le prestige est facultatif : 1 (Grands Tours, Mondiaux, Monuments), 2 (WorldTour, Europe, Nationaux), 3 (ProSeries .Pro) ou 4 (continentales). S'il manque, il est déduit du nom et de la catégorie (ex. « WorldTour », « 1.Pro », « 2.1 »). Copie les courses du calendrier L'Équipe puis mets-les à ce format.</p>
      <textarea id="raceCsv" placeholder="Il Lombardia;WorldTour;2026-10-10 10:30;1"></textarea>
      <p><button class="btn" id="raceBtn">Importer les courses</button></p></div>

    <div class="panel"><h2>Importer des coureurs</h2>
      <p class="muted">Un coureur par ligne : <code>Nom;PAYS;TEAM;spécialité;(Notes);rareté</code>. Le pays peut avoir 2 ou 3 lettres. Spécialités acceptées : Un jour, GC, TT, Sprint, Grimpeur, Collines (ou ${SPECIALTIES.join(', ')}). Raretés : commune, rare, ultra, légendaire, mythique. Un coureur déjà au catalogue (même nom) est mis à jour. Si une ligne est invalide, rien n'est importé.</p>
      <textarea id="riderCsv" placeholder="Filippo BARONCINI;ITA;UAE Team Emirates;Un jour;(506 Un jour, 391 GC, 428 TT, 126 Sprint, 184 Grimpeur, 399 Collines);rare"></textarea>
      <p><button class="btn" id="riderBtn">Importer les coureurs</button></p>
      <div id="riderReport" class="report"></div></div>

    <div class="panel"><h2>Gérer les coureurs</h2>
      <div class="filters" style="margin-top:0">
        <label>Recherche (nom ou équipe)<input id="mq" placeholder="Ex. Pogačar ou UAE"></label>
        <label>Rareté<select id="mr"><option value="">Toutes</option>${rarityOptions}</select></label>
        <span class="muted" id="mcount"></span>
      </div>
      <div class="table-wrap"><table class="mtable"><thead><tr><th>Coureur</th><th>Équipe</th><th>Rareté</th><th>Compétences</th><th></th></tr></thead>
        <tbody id="mbody"></tbody></table></div>
      <p style="margin:.8rem 0 0"><button class="btn small" id="mmore" hidden>Afficher plus</button></p></div>

    <div class="panel"><h2>Publier une actualité</h2>
      <div class="row"><input id="nt" placeholder="Titre" class="grow"></div>
      <textarea id="nb" placeholder="Message pour tous les joueurs" style="margin-top:.6rem"></textarea>
      <p><button class="btn" id="newsBtn">Publier</button></p></div>

    <div class="panel"><h2>Visuels des coureurs</h2>
      <p class="muted">Pour chaque coureur, envoie sur GitHub une photo dans le dossier <code>img/riders/</code> avec exactement le nom de fichier indiqué (.jpg, .png ou .webp). Le mot « manquant » disparaît quand la photo est trouvée.</p>
      <div class="table-wrap"><table><thead><tr><th>Coureur</th><th>Nom du fichier</th><th>Aperçu</th></tr></thead><tbody id="visBody"></tbody></table></div></div>`;

  /* ----- Prestige des courses à venir ----- */
  $$('[data-tier]').forEach(sel => {
    sel.onchange = async () => {
      const id = +sel.dataset.tier, tier = +sel.value;
      const r = races.find(x => x.id === id);
      if (!r) return;
      const { error } = await sb.from('races').update({ tier_level: tier }).eq('id', id);
      if (error) { sel.value = tierOf(r); return toast(error.message, 'error'); }
      r.tier_level = tier;
      const cur = $('#vr').value;
      $('#vr').innerHTML = raceOptionsHTML();
      $('#vr').value = cur;
      toast(`${r.name} : ${TIERS[tier].label} (${fmtMult(TIERS[tier].mult)}).`, 'ok');
    };
  });

  /* ----- Statut de chaque ligne du classement par rapport au catalogue ----- */
  const statusInfo = () => {
    const seen = new Set();
    return top30.map(r => {
      const hits = riderByKey.get(matchKey(r.rider_name)) || [];
      if (!hits.length) return { cls: 'pill', label: 'Hors catalogue', ok: false };
      if (hits.length > 1) return { cls: 'pill locked', label: 'Nom ambigu', ok: false };
      if (seen.has(hits[0].id)) return { cls: 'pill locked', label: 'Doublon', ok: false };
      seen.add(hits[0].id);
      return { cls: 'pill open', label: '✓ ' + hits[0].name, ok: true };
    });
  };
  /* Résultats prêts pour validate_race (uniquement les coureurs du catalogue) */
  const matchedResults = () => {
    const seen = new Set(), out = [];
    top30.forEach(r => {
      const hits = riderByKey.get(matchKey(r.rider_name)) || [];
      if (hits.length === 1 && !seen.has(hits[0].id)) {
        seen.add(hits[0].id);
        out.push({ pos: r.position, rider_id: hits[0].id });
      }
    });
    return out;
  };
  const refreshStatus = () => {
    const info = statusInfo();
    info.forEach((s, i) => {
      const td = $(`[data-st="${i}"]`);
      if (td) td.innerHTML = `<span class="${s.cls}">${esc(s.label)}</span>`;
    });
    const n = info.filter(s => s.ok).length;
    $('#vSummary').textContent = top30.length
      ? `${top30.length} place${top30.length > 1 ? 's' : ''} · ${n} coureur${n > 1 ? 's' : ''} du catalogue crédité${n > 1 ? 's' : ''} · ${top30.length - n} ignoré${top30.length - n > 1 ? 's' : ''} (hors catalogue, doublon ou ambigu)`
      : '';
    $('#vBtn').disabled = n === 0;
  };
  const drawTop = () => {
    $('#vTable').innerHTML = top30.length
      ? `<table><thead><tr><th class="num">Place</th><th>Coureur (modifiable)</th><th>Catalogue</th></tr></thead><tbody>
        ${top30.map((r, i) => `<tr><td class="num">${r.position}</td>
          <td><input data-vn="${i}" value="${esc(r.rider_name)}" style="width:100%;min-width:200px" aria-label="Nom du coureur à la place ${r.position}"></td>
          <td data-st="${i}"></td></tr>`).join('')}</tbody></table>`
      : '';
    $$('[data-vn]').forEach(inp => {
      inp.oninput = () => { top30[+inp.dataset.vn].rider_name = inp.value; refreshStatus(); };
    });
    refreshStatus();
  };

  /* ----- Listes dérivées de la liste des coureurs ----- */
  const rebuildLookups = () => {
    riderByKey = new Map();
    riders.forEach(r => {
      const k = matchKey(r.name);
      riderByKey.set(k, [...(riderByKey.get(k) || []), r]);
    });
    if (top30.length) refreshStatus();
  };
  const drawVisuals = () => {
    $('#visBody').innerHTML = riders.map(r => {
      const sl = slug(r.name);
      return `<tr><td>${esc(r.name)}</td><td><code>${sl}.jpg</code></td><td><span class="muted">manquant</span><img class="thumb" src="img/riders/${sl}.jpg" alt="" data-slug="${sl}" data-i="0" onload="this.previousElementSibling.hidden=true" onerror="imgFallback(this)"></td></tr>`;
    }).join('');
  };
  const drawManage = () => {
    const fq = nameKey($('#mq').value), fr = $('#mr').value;
    const list = riders.filter(r => (!fr || r.rarity === fr)
      && (!fq || nameKey(r.name).includes(fq) || nameKey(r.team).includes(fq)));
    const part = list.slice(0, shown);
    $('#mcount').textContent = `${list.length} coureur${list.length > 1 ? 's' : ''}`;
    $('#mbody').innerHTML = part.length ? part.map(r => `<tr>
        <td>${flag(r.country)} <b>${esc(r.name)}</b></td>
        <td>${esc(r.team || '–')}</td>
        <td>${RARITY[r.rarity].label}</td>
        <td style="min-width:130px">${RiderStatsBars(r, { compact: true }) || '<span class="muted">–</span>'}</td>
        <td class="act"><button class="btn small" data-edit="${r.id}">Éditer</button> <button class="btn small danger" data-del="${r.id}">Supprimer</button></td>
      </tr>`).join('')
      : '<tr><td colspan="5" class="muted">Aucun coureur ne correspond.</td></tr>';
    $('#mmore').hidden = list.length <= shown;
  };
  const reloadRiders = async () => {
    riders = await fetchAll(() => sb.from('riders').select('*').order('name').order('id'));
    rebuildLookups(); drawManage(); drawVisuals();
  };

  /* ----- Cadeau de boosters : choix du joueur ----- */
  const drawPlayers = () => {
    const fq = nameKey($('#gq').value);
    const list = players.filter(p => !fq || nameKey(p.username).includes(fq));
    const part = list.slice(0, 200);
    $('#gsel').innerHTML = part.length
      ? part.map(p => `<option value="${p.id}" ${picked && picked.id === p.id ? 'selected' : ''}>${esc(p.username)}</option>`).join('')
      : '<option value="" disabled>Aucun joueur ne correspond</option>';
    if (list.length > part.length) {
      $('#gsel').insertAdjacentHTML('beforeend', `<option value="" disabled>… ${list.length - part.length} autre(s) : affine la recherche</option>`);
    }
  };
  const drawPicked = () => {
    $('#gpicked').textContent = picked ? `Destinataire : ${picked.username}` : 'Aucun joueur sélectionné.';
  };
  $('#gq').oninput = drawPlayers;
  $('#gsel').onchange = () => {
    picked = players.find(p => p.id === $('#gsel').value) || null;
    drawPicked();
  };
  $('#gAll').onchange = () => {
    $('#gWho').style.display = $('#gAll').checked ? 'none' : '';
  };
  $('#gBtn').onclick = async () => {
    const readQty = id => {
      const raw = $(id).value.trim();
      if (raw === '') return 0;
      const v = Number(raw);
      return Number.isInteger(v) ? v : NaN;
    };
    const bronze = readQty('#gBronze'), silver = readQty('#gSilver'), gold = readQty('#gGold');
    if ([bronze, silver, gold].some(v => Number.isNaN(v) || v < 0 || v > 100)) {
      return toast('Quantités : des nombres entiers de 0 à 100.', 'error');
    }
    if (bronze + silver + gold === 0) return toast('Choisis au moins un booster à offrir.', 'error');
    const all = $('#gAll').checked;
    if (!all && !picked) return toast('Choisis un joueur, ou coche « Distribuer à tous les joueurs ».', 'error');
    const direct = $('#gDirect').checked;
    const message = $('#gmsg').value.trim();

    const parts = [];
    if (bronze) parts.push(`${bronze} booster${bronze > 1 ? 's' : ''}`);
    if (silver) parts.push(`${silver} Argent`);
    if (gold) parts.push(`${gold} Or`);
    const who = all ? `les ${players.length} joueurs` : picked.username;
    const total = all ? players.length : 1;
    const ok = await confirmBox(
      `Offrir ${parts.join(' + ')} à ${who}${all ? ` (${total * (bronze + silver + gold)} boosters au total)` : ''} ${direct ? ', crédités tout de suite' : ', à réclamer depuis la messagerie'} ?`,
      'Envoyer'
    );
    if (!ok) return;

    const btn = $('#gBtn'); btn.disabled = true;
    const r = await rpc('admin_give_boosters', {
      p_user_id: all ? null : picked.id,
      p_all: all,
      p_bronze: bronze,
      p_silver: silver,
      p_gold: gold,
      p_message: message,
      p_direct: direct,
    });
    btn.disabled = false;
    if (!r.ok) return;
    toast(`Cadeau envoyé à ${r.data} joueur${r.data > 1 ? 's' : ''}.`, 'ok');
    $('#gBronze').value = '0'; $('#gSilver').value = '0'; $('#gGold').value = '0';
    $('#gmsg').value = '';
    $('#gDirect').checked = false;
  };

  /* ----- Édition d'un coureur (fenêtre modale) ----- */
  const editRider = r => {
    const m = openModal(`<h3>Modifier ${esc(r.name)}</h3>
      <form id="rf" class="rform">
        <label>Nom<input name="name" required maxlength="80" value="${esc(r.name)}"></label>
        <label>Pays (code à 2 ou 3 lettres)<input name="country" maxlength="3" value="${esc(r.country)}"></label>
        <label>Équipe<input name="team" maxlength="80" value="${esc(r.team || '')}"></label>
        <label>Spécialité<select name="specialty">${SPECIALTIES.map(s => `<option value="${s}" ${s === r.specialty ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
        <label>Rareté<select name="rarity">${RARITY_ORDER.map(k => `<option value="${k}" ${k === r.rarity ? 'selected' : ''}>${RARITY[k].label}</option>`).join('')}</select></label>
        <fieldset class="stats-edit"><legend>Compétences</legend>
          ${STAT_DEFS.map(s => `<label>${esc(s.label)}<input type="number" min="0" step="1" inputmode="numeric" name="${s.key}" value="${Number(r[s.key]) || 0}"></label>`).join('')}
        </fieldset>
        <div id="rprev"></div>
        <p id="rerr" class="error" role="alert"></p>
        <div class="row"><button type="button" class="btn" data-x>Annuler</button><button type="submit" class="btn primary">Enregistrer</button></div>
      </form>`);
    const f = $('#rf', m.box);
    const readStats = () => Object.fromEntries(STAT_DEFS.map(s => [s.key, Math.max(0, parseInt(f.elements[s.key].value, 10) || 0)]));
    const preview = () => { $('#rprev', m.box).innerHTML = RiderStatsBars(readStats()); };
    STAT_DEFS.forEach(s => { f.elements[s.key].oninput = preview; });
    preview();
    $('[data-x]', m.box).onclick = m.close;
    f.onsubmit = async e => {
      e.preventDefault();
      const err = $('#rerr', m.box); err.textContent = '';
      const name = f.elements['name'].value.trim().replace(/\s+/g, ' ');
      if (!name) { err.textContent = 'Le nom est obligatoire.'; return; }
      const rawCountry = f.elements['country'].value.trim();
      const country = rawCountry ? toIso2(rawCountry) : '';
      if (country === null) { err.textContent = 'Code pays inconnu (2 ou 3 lettres, ex. FR ou FRA).'; return; }
      const patch = {
        name, country,
        team: f.elements['team'].value.trim(),
        specialty: f.elements['specialty'].value,
        rarity: f.elements['rarity'].value,
        ...readStats(),
      };
      const btn = $('[type="submit"]', f); btn.disabled = true;
      const { data, error } = await sb.from('riders').update(patch).eq('id', r.id).select().single();
      btn.disabled = false;
      if (error) {
        err.textContent = /duplicate|unique/i.test(error.message) ? 'Un coureur porte déjà ce nom.' : error.message;
        return;
      }
      riders = riders.map(x => (x.id === r.id ? data : x)).sort((a, b) => a.name.localeCompare(b.name));
      rebuildLookups(); drawManage(); drawVisuals();
      m.close();
      toast('Coureur modifié.', 'ok');
    };
  };

  /* ----- Suppression d'un coureur (avec confirmation) ----- */
  const deleteRider = async r => {
    let n = 0;
    try {
      const { count } = await sb.from('user_cards').select('id', { count: 'exact', head: true }).eq('rider_id', r.id);
      n = count || 0;
    } catch (e) { n = 0; }
    const msg = n
      ? `Supprimer définitivement ${r.name} ? ${n} exemplaire${n > 1 ? 's' : ''} détenu${n > 1 ? 's' : ''} par des joueurs ${n > 1 ? 'seront supprimés' : 'sera supprimé'}, ainsi que les annonces, vitrines et classeurs concernés. Les équipes à venir qui l'utilisent seront supprimées. Les joueurs seront prévenus.`
      : `Supprimer définitivement ${r.name} du catalogue ?`;
    if (!await confirmBox(msg, 'Supprimer')) return;
    const res = await rpc('admin_delete_rider', { p_id: r.id });
    if (res.ok) {
      riders = riders.filter(x => x.id !== r.id);
      rebuildLookups(); drawManage(); drawVisuals();
      toast(res.data ? `Carte supprimée (${res.data} exemplaire${res.data > 1 ? 's' : ''} retiré${res.data > 1 ? 's' : ''}).` : 'Carte supprimée.', 'ok');
    }
  };

  rebuildLookups(); drawManage(); drawVisuals(); drawPlayers(); drawPicked();

  $('#mq').oninput = () => { shown = 50; drawManage(); };
  $('#mr').oninput = () => { shown = 50; drawManage(); };
  $('#mmore').onclick = () => { shown += 50; drawManage(); };
  $('#mbody').onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    const id = +(b.dataset.edit || b.dataset.del);
    const r = riders.find(x => x.id === id);
    if (!r) return;
    if (b.dataset.edit) editRider(r); else deleteRider(r);
  };

  /* ----- Validation de course : récupération automatique du classement ----- */
  $('#vFetch').onclick = async () => {
    const url = $('#vurl').value.trim();
    if (!url) return toast('Colle d\'abord le lien de la page de résultats.', 'error');
    const btn = $('#vFetch'); btn.disabled = true;
    $('#vStatus').className = 'muted';
    $('#vStatus').textContent = 'Récupération en cours…';
    const out = await callFn('fetch-race-results', { url });
    btn.disabled = false;
    if (!out.ok) {
      $('#vStatus').className = 'error';
      $('#vStatus').textContent = out.error + ' Tu peux coller les résultats à la main dans « Saisie manuelle ».';
      $('#vManualBox').open = true;
      return;
    }
    top30 = out.data.results.map(r => ({ position: r.position, rider_name: r.rider_name }));
    $('#vStatus').className = 'muted';
    $('#vStatus').textContent = `${top30.length} résultat${top30.length > 1 ? 's' : ''} récupéré${top30.length > 1 ? 's' : ''}. Vérifie le tableau ci-dessous avant de valider.${out.data.warning ? ' ⚠ ' + out.data.warning : ''}`;
    drawTop();
  };

  /* ----- Validation de course : saisie manuelle de secours ----- */
  $('#vPasteBtn').onclick = () => {
    const list = parsePastedResults($('#vPaste').value);
    if (!list.length) return toast('Colle au moins un coureur (un par ligne).', 'error');
    top30 = list;
    $('#vStatus').className = 'muted';
    $('#vStatus').textContent = `${top30.length} ligne${top30.length > 1 ? 's' : ''} saisie${top30.length > 1 ? 's' : ''} à la main. Vérifie le tableau ci-dessous avant de valider.`;
    drawTop();
  };

  /* ----- Validation de course : calcul et distribution des gains ----- */
  $('#vBtn').onclick = async () => {
    const raceId = +$('#vr').value;
    if (!raceId) return toast('Aucune course sélectionnée.', 'error');
    const n = statusInfo().filter(s => s.ok).length;
    if (!n) return toast('Aucun coureur du catalogue dans ce classement.', 'error');
    const race = races.find(r => r.id === raceId);
    const raceName = race ? race.name : 'cette course';
    const coef = race ? fmtMult(courseMult(race)) : fmtMult(1);
    if (!await confirmBox(`Valider définitivement « ${raceName} » (coefficient de la course ${coef}) ? ${n} coureur${n > 1 ? 's' : ''} du catalogue sera${n > 1 ? 'ont' : ''} pris en compte, les points et pièces seront crédités aux joueurs.`, 'Valider')) return;

    const btn = $('#vBtn'); btn.disabled = true;
    const out = await callFn('process-race-scores', {
      race_id: raceId,
      results: top30.map(r => ({ position: r.position, rider_name: String(r.rider_name).trim() })),
    });
    if (out.ok) {
      const d = out.data;
      toast(`Course validée (${fmtMult(d.multiplier ?? 1)}) : ${d.players} équipe${d.players > 1 ? 's' : ''} créditée${d.players > 1 ? 's' : ''}, ${d.total_points} points distribués.`, 'ok');
      pageAdmin();
      return;
    }
    if (out.unreachable) {
      /* Secours : la fonction serveur est injoignable, on applique le même calcul SQL directement */
      if (await confirmBox('La fonction serveur est injoignable. Valider directement avec le calcul intégré à la base (même barème, même résultat) ?', 'Valider directement')) {
        const r = await rpc('validate_race', {
          p_race_id: raceId,
          p_results: matchedResults(),
          p_names: top30.map(t => ({ pos: t.position, name: String(t.rider_name).trim() })),
        });
        if (r.ok) { toast('Course validée, gains distribués.', 'ok'); pageAdmin(); return; }
      }
    } else {
      toast(out.error, 'error');
    }
    btn.disabled = false;
    refreshStatus();
  };

  /* ----- Import des courses (prestige facultatif en 4e champ, sinon deduit) ----- */
  $('#raceBtn').onclick = async () => {
    const rows = []; const bad = [];
    for (const line of $('#raceCsv').value.split('\n').map(l => l.trim()).filter(Boolean)) {
      const [name, category = '', dt, tierRaw = ''] = line.split(';').map(s => s.trim());
      const d = dt ? new Date(dt.replace(' ', 'T')) : null;
      const tier = tierRaw === '' ? guessTier(name, category) : parseInt(tierRaw, 10);
      if (!name || !d || isNaN(d) || ![1, 2, 3, 4].includes(tier)) { bad.push(line); continue; }
      rows.push({ name, category, start_at: d.toISOString(), tier_level: tier });
    }
    if (bad.length) return toast('Ligne invalide : ' + bad[0], 'error');
    if (!rows.length) return toast('Rien à importer.', 'error');
    const { error } = await sb.from('races').upsert(rows, { onConflict: 'name,start_at', ignoreDuplicates: true });
    if (error) return toast(error.message, 'error');
    toast(`${rows.length} course(s) importée(s).`, 'ok'); pageAdmin();
  };

  /* ----- Import des coureurs (création ou mise à jour, en une seule requête) ----- */
  $('#riderBtn').onclick = async () => {
    const report = $('#riderReport');
    report.innerHTML = '';
    const { rows, errors } = parseRidersText($('#riderCsv').value);
    if (errors.length) {
      report.innerHTML = `<div class="panel" style="margin:.8rem 0 0"><b class="error">${errors.length} ligne(s) invalide(s) : rien n'a été importé.</b>
        <ul>${errors.slice(0, 20).map(e => `<li>Ligne ${e.n} : ${esc(e.error)}</li>`).join('')}</ul>
        ${errors.length > 20 ? `<p class="muted" style="margin:.4rem 0 0">… et ${errors.length - 20} autre(s).</p>` : ''}</div>`;
      return toast('Corrige les lignes invalides avant d\'importer.', 'error');
    }
    if (!rows.length) return toast('Rien à importer.', 'error');

    /* Un même coureur répété dans le texte : la dernière ligne l'emporte.
       Un coureur déjà au catalogue (nom comparé sans accents ni majuscules) garde son nom actuel. */
    const existing = new Map(riders.map(r => [nameKey(r.name), r]));
    const unique = new Map();
    rows.forEach(r => unique.set(nameKey(r.name), r));
    let created = 0, updated = 0;
    const payload = [...unique.entries()].map(([k, r]) => {
      const ex = existing.get(k);
      if (ex) { updated++; return { ...r, name: ex.name }; }
      created++;
      return r;
    });

    if (!await confirmBox(`Importer ${created} nouveau(x) coureur(s) et mettre à jour ${updated} coureur(s) existant(s) ?`, 'Importer')) return;
    const { error } = await sb.from('riders').upsert(payload, { onConflict: 'name' });
    if (error) return toast(error.message, 'error');
    $('#riderCsv').value = '';
    report.innerHTML = `<p class="muted" style="margin:.8rem 0 0">Import terminé : ${created} créé(s), ${updated} mis à jour.</p>`;
    toast(`${created} créé(s), ${updated} mis à jour.`, 'ok');
    await reloadRiders();
  };

  /* ----- Actualité ----- */
  $('#newsBtn').onclick = async () => {
    const t = $('#nt').value.trim(); if (!t) return toast('Ajoute un titre.', 'error');
    const r = await rpc('post_news', { p_title: t, p_body: $('#nb').value.trim() });
    if (r.ok) { toast('Actualité publiée.', 'ok'); $('#nt').value = ''; $('#nb').value = ''; }
  };
}

/* =====================================================================
   ADMIN > VARIANTES : créer une variante et choisir les coureurs qui en font partie
   ===================================================================== */
async function adminVariants() {
  let vars, ridersAll, setRows;
  const loadAll = () => Promise.all([
    q(sb.from('card_variants').select('*').order('created_at')),
    fetchAll(() => sb.from('variant_cards').select('variant,rider_id').order('variant').order('rider_id')),
  ]);
  try {
    ridersAll = await fetchAll(() => sb.from('riders').select('id,name,rarity,team,country').order('name').order('id'));
    [vars, setRows] = await loadAll();
  } catch (e) {
    app.innerHTML = `<h1>Administration</h1>${adminTabs('variantes')}
      <div class="panel"><b class="error">Tables des variantes introuvables.</b>
      <p class="muted" style="margin:.4rem 0 0">Exécute migration_variants.sql dans Supabase (SQL Editor), puis recharge cette page. Détail : ${esc(e.message || e)}</p></div>`;
    return;
  }
  const ridersById = new Map(ridersAll.map(r => [r.id, r]));
  const sets = new Map(), circ = new Map();
  const buildSets = () => {
    sets.clear();
    setRows.forEach(s => { if (!sets.has(s.variant)) sets.set(s.variant, new Set()); sets.get(s.variant).add(s.rider_id); });
  };
  const countCirc = () => Promise.all(vars.map(async v => {
    const { count } = await sb.from('user_cards').select('id', { count: 'exact', head: true }).eq('variant', v.key);
    circ.set(v.key, count || 0);
  }));
  buildSets();
  await countCirc();

  app.innerHTML = `<h1>Administration</h1>${adminTabs('variantes')}
    <div class="panel"><h2>Variantes de cartes</h2>
      <p class="muted">Une variante (Givré, par exemple) est une version spéciale de certains coureurs. Elle n'est obtenue que dans les boosters éphémères configurés avec cette variante : crée-la ici, choisis ses coureurs, puis crée le booster dans l'onglet Boutique.</p>
      <p><button class="btn primary" id="vNew">Créer une variante</button></p>
      <div class="table-wrap"><table><thead><tr><th>Variante</th><th class="num">Coureurs</th><th class="num">Cartes en circulation</th><th>Statut</th><th></th></tr></thead>
        <tbody id="vbody"></tbody></table></div></div>`;

  const draw = () => {
    $('#vbody').innerHTML = vars.length ? vars.map(v => `<tr>
        <td><span style="font-size:1.3rem">${esc(v.icon)}</span> <b style="color:${esc(v.color)}">${esc(v.label)}</b><br><span class="muted"><code>${esc(v.key)}</code></span></td>
        <td class="num">${(sets.get(v.key) || new Set()).size}</td>
        <td class="num">${circ.get(v.key) || 0}</td>
        <td><span class="pill ${v.is_active ? 'open' : ''}">${v.is_active ? 'Active' : 'Désactivée'}</span></td>
        <td class="act">
          <button class="btn small" data-vriders="${esc(v.key)}">Coureurs</button>
          <button class="btn small" data-vedit="${esc(v.key)}">Éditer</button>
          <button class="btn small" data-vtoggle="${esc(v.key)}">${v.is_active ? 'Désactiver' : 'Activer'}</button>
          <button class="btn small danger" data-vdel="${esc(v.key)}">Supprimer</button></td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">Aucune variante pour le moment.</td></tr>';
  };
  const reload = async () => {
    [vars, setRows] = await loadAll();
    buildSets();
    await countCirc();
    draw();
    loadVariants();
  };

  /* Création / édition d'une variante (v = null pour une création) */
  const editVariant = v => {
    const m = openModal(`<h3>${v ? 'Modifier' : 'Créer'} une variante</h3>
      <form id="vf" class="rform">
        <label>Identifiant (minuscules, chiffres ou _ ; non modifiable ensuite)<input name="key" required maxlength="20" pattern="[a-z0-9_]{2,20}" value="${esc(v?.key || '')}" ${v ? 'readonly' : ''} placeholder="frost"></label>
        <label>Nom affiché<input name="label" required maxlength="40" value="${esc(v?.label || '')}" placeholder="Givré"></label>
        <div class="formgrid">
          <label>Icône (emoji)<input name="icon" maxlength="8" value="${esc(v?.icon || '✨')}"></label>
          <label>Couleur<input name="color" type="color" value="${esc(v?.color || '#7CD4FF')}"></label>
        </div>
        <label>Description (300 caractères maximum)<textarea name="desc" maxlength="300" style="min-height:60px">${esc(v?.description || '')}</textarea></label>
        <p id="verr" class="error" role="alert"></p>
        <div class="row"><button type="button" class="btn" data-x>Annuler</button><button type="submit" class="btn primary">${v ? 'Enregistrer' : 'Créer'}</button></div>
      </form>`);
    const f = $('#vf', m.box);
    $('[data-x]', m.box).onclick = m.close;
    f.onsubmit = async e => {
      e.preventDefault();
      const err = $('#verr', m.box); err.textContent = '';
      const k = f.elements['key'].value.trim();
      if (!/^[a-z0-9_]{2,20}$/.test(k) || k === 'standard') { err.textContent = 'Identifiant invalide (2 à 20 caractères : a-z, 0-9, _).'; return; }
      const label = f.elements['label'].value.trim();
      if (!label) { err.textContent = 'Le nom est obligatoire.'; return; }
      const payload = {
        label,
        icon: f.elements['icon'].value.trim() || '✨',
        color: f.elements['color'].value,
        description: f.elements['desc'].value.trim(),
      };
      const btn = $('[type="submit"]', f); btn.disabled = true;
      const { error } = v
        ? await sb.from('card_variants').update(payload).eq('key', v.key)
        : await sb.from('card_variants').insert({ key: k, ...payload });
      btn.disabled = false;
      if (error) { err.textContent = /duplicate|unique/i.test(error.message) ? 'Cet identifiant existe déjà.' : error.message; return; }
      m.close();
      toast(v ? 'Variante modifiée.' : 'Variante créée : ajoute maintenant ses coureurs.', 'ok');
      reload();
    };
  };

  /* Choix des coureurs d'une variante */
  const manageRiders = v => {
    const cur = new Set(sets.get(v.key) || []);
    const orig = new Set(cur);
    const m = openModal(`<h3>Coureurs : ${esc(v.icon)} ${esc(v.label)}</h3>
      <p class="muted">Ces coureurs existeront en version « ${esc(v.label)} ». Pour une image dédiée, dépose-la dans <code>img/variants/${esc(v.key)}/nom-du-coureur.jpg</code> (même nom de fichier que la photo normale). Sans image dédiée, la photo normale reçoit l'effet de la variante.</p>
      <label>Rechercher un coureur (nom ou équipe)<input id="vq2" placeholder="Ex. Pogačar ou UAE" autocomplete="off"></label>
      <select id="vlist" multiple size="7" style="width:100%;margin-top:.4rem" aria-label="Coureurs disponibles"></select>
      <div class="btnrow">
        <button type="button" class="btn small" id="vadd">Ajouter la sélection</button>
        <button type="button" class="btn small" id="vaddall">Ajouter tous les résultats de la recherche</button>
        <button type="button" class="btn small danger" id="vclear">Tout retirer</button>
      </div>
      <p class="muted" id="vcount" style="margin:0 0 .4rem"></p>
      <div class="chips" id="vchips"></div>
      <p id="verr2" class="error" role="alert"></p>
      <div class="row"><button type="button" class="btn" data-x>Annuler</button><button type="button" class="btn primary" id="vsave">Enregistrer</button></div>`, { wide: true });
    const filtered = () => {
      const fq = nameKey($('#vq2', m.box).value);
      return ridersAll.filter(r => !cur.has(r.id) && (!fq || nameKey(r.name).includes(fq) || nameKey(r.team).includes(fq)));
    };
    const drawSet = () => {
      const list = filtered();
      $('#vlist', m.box).innerHTML = list.length
        ? list.slice(0, 300).map(r => `<option value="${r.id}">${esc(r.name)} · ${RARITY[r.rarity].label}${r.team ? ' · ' + esc(r.team) : ''}</option>`).join('')
        : '<option value="" disabled>Aucun coureur ne correspond</option>';
      $('#vcount', m.box).textContent = `${cur.size} coureur${cur.size > 1 ? 's' : ''} dans la variante.`;
      const ids = [...cur];
      $('#vchips', m.box).innerHTML = ids.slice(0, 120).map(id => {
        const r = ridersById.get(id);
        return `<span class="chip">${esc(r ? r.name : '#' + id)}<button type="button" data-rm="${id}" aria-label="Retirer">×</button></span>`;
      }).join('') + (ids.length > 120 ? `<span class="muted">… et ${ids.length - 120} autre(s)</span>` : '');
    };
    drawSet();
    $('#vq2', m.box).oninput = drawSet;
    $('#vadd', m.box).onclick = () => { [...$('#vlist', m.box).selectedOptions].forEach(o => { if (o.value) cur.add(+o.value); }); drawSet(); };
    $('#vaddall', m.box).onclick = () => {
      if (!$('#vq2', m.box).value.trim()) return toast('Tape d\'abord une recherche (nom ou équipe) avant d\'ajouter tous les résultats.', 'error');
      filtered().forEach(r => cur.add(r.id));
      drawSet();
    };
    $('#vclear', m.box).onclick = () => { cur.clear(); drawSet(); };
    $('#vchips', m.box).onclick = e => {
      const rm = e.target.closest('[data-rm]');
      if (!rm) return;
      cur.delete(+rm.dataset.rm);
      drawSet();
    };
    $('[data-x]', m.box).onclick = m.close;
    $('#vsave', m.box).onclick = async () => {
      const err = $('#verr2', m.box); err.textContent = '';
      const toAdd = [...cur].filter(id => !orig.has(id)), toDel = [...orig].filter(id => !cur.has(id));
      const btn = $('#vsave', m.box); btn.disabled = true;
      for (let i = 0; i < toAdd.length; i += 500) {
        const rows = toAdd.slice(i, i + 500).map(id => ({ variant: v.key, rider_id: id }));
        const { error } = await sb.from('variant_cards').insert(rows);
        if (error) { btn.disabled = false; err.textContent = error.message; return; }
      }
      for (let i = 0; i < toDel.length; i += 200) {
        const { error } = await sb.from('variant_cards').delete().eq('variant', v.key).in('rider_id', toDel.slice(i, i + 200));
        if (error) { btn.disabled = false; err.textContent = error.message; return; }
      }
      btn.disabled = false;
      m.close();
      toast(`Variante mise à jour : ${toAdd.length} ajouté(s), ${toDel.length} retiré(s).`, 'ok');
      reload();
    };
  };

  $('#vNew').onclick = () => editVariant(null);
  $('#vbody').onclick = async e => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const k = btn.dataset.vedit || btn.dataset.vriders || btn.dataset.vtoggle || btn.dataset.vdel;
    const v = vars.find(x => x.key === k);
    if (!v) return;
    if (btn.dataset.vedit) return editVariant(v);
    if (btn.dataset.vriders) return manageRiders(v);
    if (btn.dataset.vtoggle) {
      const { error } = await sb.from('card_variants').update({ is_active: !v.is_active }).eq('key', v.key);
      if (error) return toast(error.message, 'error');
      toast(v.is_active ? 'Variante désactivée : plus aucun booster ne peut la donner.' : 'Variante activée.', 'ok');
      return reload();
    }
    if (btn.dataset.vdel) {
      const n = circ.get(v.key) || 0;
      if (!await confirmBox(`Supprimer la variante « ${v.label} » et sa liste de coureurs ?${n ? ` ${n} carte${n > 1 ? 's' : ''} déjà obtenue${n > 1 ? 's' : ''} par des joueurs resteront dans leur collection.` : ''}`, 'Supprimer')) return;
      const { error } = await sb.from('card_variants').delete().eq('key', v.key);
      if (error) return toast(error.message, 'error');
      toast('Variante supprimée.', 'ok');
      reload();
    }
  };
  draw();
}

/* =====================================================================
   ADMIN > CARTES SPÉCIALES : vélos, bidons, photos d'équipe, légendes Gold
   Non jouables. Elles se collent dans le classeur, sur la page de leur équipe
   (ou sur la page des Légendes pour les Gold).
   ===================================================================== */
async function adminSpecialCards() {
  const SPECIAL_FILTER = 'kind.neq.rider,rarity.eq.gold';
  let list, allTeams;
  const loadList = () => fetchAll(() => sb.from('riders').select('*').or(SPECIAL_FILTER).order('name').order('id'));
  try {
    [list, allTeams] = await Promise.all([loadList(), fetchAll(() => sb.from('riders').select('id,team').order('id'))]);
  } catch (e) {
    app.innerHTML = `<h1>Administration</h1>${adminTabs('cartes')}
      <div class="panel"><b class="error">Cartes spéciales indisponibles.</b>
      <p class="muted" style="margin:.4rem 0 0">Exécute migration_collections.sql dans Supabase (SQL Editor), puis recharge cette page. Détail : ${esc(e.message || e)}</p></div>`;
    return;
  }
  const teamNames = [...new Set(allTeams.map(r => r.team).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const typeOf = r => (r.rarity === 'gold' ? 'gold' : kindOf(r));
  const TYPE_LABEL = { bike: '🚲 Vélo', bottle: '🥤 Bidon', team_photo: '👥 Photo d\'équipe', gold: '🏆 Légende Gold' };
  const ZERO = { oneday: 0, gc: 0, tt: 0, sprint: 0, climber: 0, hills: 0 };

  app.innerHTML = `<h1>Administration</h1>${adminTabs('cartes')}
    <div class="panel"><h2>Cartes spéciales</h2>
      <p class="muted">Cartes de collection non jouables pour le moment : vélos, bidons, photos d'équipe (collés sur la page de leur équipe dans le classeur) et Légendes Gold (anciens coureurs). Pour les distribuer, crée un booster éphémère dont le pool contient ces cartes (onglet Boutique).</p>
      <p><button class="btn primary" id="cNew">Créer une carte</button></p>
      <div class="table-wrap"><table><thead><tr><th>Carte</th><th>Type</th><th>Équipe</th><th>Rareté</th><th></th></tr></thead>
        <tbody id="cbody"></tbody></table></div></div>`;

  const draw = () => {
    $('#cbody').innerHTML = list.length ? list.map(r => `<tr>
        <td><div class="row" style="flex-wrap:nowrap"><span class="mini" style="width:${CARD_KINDS[kindOf(r)].land ? 84 : 54}px">${cardHTML(r)}</span><b>${esc(r.name)}</b></div></td>
        <td>${esc(TYPE_LABEL[typeOf(r)] || typeOf(r))}</td>
        <td>${esc(r.team || '–')}</td>
        <td>${esc(RARITY[r.rarity]?.label || r.rarity)}</td>
        <td class="act"><button class="btn small" data-cedit="${r.id}">Éditer</button> <button class="btn small danger" data-cdel="${r.id}">Supprimer</button></td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">Aucune carte spéciale pour le moment.</td></tr>';
  };
  const reload = async () => { list = await loadList(); draw(); };

  const edit = r => {
    const type0 = r ? typeOf(r) : 'bike';
    const m = openModal(`<h3>${r ? 'Modifier' : 'Créer'} une carte spéciale</h3>
      <form id="cf" class="rform">
        <label>Type<select name="type">${Object.entries(TYPE_LABEL).map(([k, l]) => `<option value="${k}" ${k === type0 ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        <label>Nom de la carte (unique)<input name="name" required maxlength="80" value="${esc(r?.name || '')}" placeholder="Ex. Colnago V4Rs UAE Team Emirates"></label>
        <label><span id="tlabel">Équipe</span><input name="team" list="tlist" maxlength="80" value="${esc(r?.team || '')}"><datalist id="tlist">${teamNames.map(t => `<option value="${esc(t)}"></option>`).join('')}</datalist></label>
        <div id="goldF"><label>Pays (code à 2 ou 3 lettres)<input name="country" maxlength="3" value="${esc(r?.country || '')}"></label></div>
        <div id="rarF"><label>Rareté (pour les boosters)<select name="rarity">${RARITY_ORDER.filter(k => k !== 'gold').map(k => `<option value="${k}" ${(r?.rarity || 'rare') === k ? 'selected' : ''}>${RARITY[k].label}</option>`).join('')}</select></label></div>
        <label>Image (facultatif : https://… ou img/…)<input name="image" maxlength="500" value="${esc(r?.image_url || '')}" placeholder="vide = chemin automatique"></label>
        <p class="muted" id="chint" style="margin:0"></p>
        <p id="cerr" class="error" role="alert"></p>
        <div class="row"><button type="button" class="btn" data-x>Annuler</button><button type="submit" class="btn primary">${r ? 'Enregistrer' : 'Créer la carte'}</button></div>
      </form>`);
    const f = $('#cf', m.box);
    const sync = () => {
      const t = f.elements['type'].value;
      $('#goldF', m.box).hidden = t !== 'gold';
      $('#rarF', m.box).hidden = t === 'gold';
      $('#tlabel', m.box).textContent = t === 'gold' ? 'Dernière équipe (facultatif)' : 'Équipe (obligatoire : elle choisit la page du classeur)';
      const sl = slug(f.elements['name'].value || 'nom-de-la-carte');
      $('#chint', m.box).innerHTML = `Image par défaut : <code>${t === 'gold' ? `img/riders/${sl}.jpg` : `img/cards/${t}/${sl}.jpg`}</code> (format 11:18, par exemple 550 × 900 px${t === 'gold' || t === 'bottle' ? '' : ' ; horizontal : 900 × 550 px'}).`;
    };
    f.elements['type'].onchange = sync;
    f.elements['name'].oninput = sync;
    sync();
    $('[data-x]', m.box).onclick = m.close;
    f.onsubmit = async e => {
      e.preventDefault();
      const err = $('#cerr', m.box); err.textContent = '';
      const type = f.elements['type'].value;
      const name = f.elements['name'].value.trim().replace(/\s+/g, ' ');
      const team = f.elements['team'].value.trim();
      if (!name) { err.textContent = 'Le nom est obligatoire.'; return; }
      if (type !== 'gold' && !team) { err.textContent = 'Choisis l\'équipe : elle détermine la page du classeur.'; return; }
      const image = f.elements['image'].value.trim();
      if (image && !/^(https:\/\/|img\/)/.test(image)) { err.textContent = 'L\'image doit commencer par https:// ou img/.'; return; }
      let payload;
      if (type === 'gold') {
        const raw = f.elements['country'].value.trim();
        const country = raw ? toIso2(raw) : '';
        if (country === null) { err.textContent = 'Code pays inconnu (ex. FR ou FRA).'; return; }
        payload = { name, kind: 'rider', team, country, specialty: 'vintage', rarity: 'gold', image_url: image || null, ...ZERO };
      } else {
        payload = { name, kind: type, team, country: '', specialty: 'complet', rarity: f.elements['rarity'].value, image_url: image || null, ...ZERO };
      }
      const btn = $('[type="submit"]', f); btn.disabled = true;
      const { error } = r ? await sb.from('riders').update(payload).eq('id', r.id) : await sb.from('riders').insert(payload);
      btn.disabled = false;
      if (error) { err.textContent = /duplicate|unique/i.test(error.message) ? 'Une carte porte déjà ce nom.' : error.message; return; }
      m.close();
      toast(r ? 'Carte modifiée.' : 'Carte créée.', 'ok');
      reload();
    };
  };

  $('#cNew').onclick = () => edit(null);
  $('#cbody').onclick = async e => {
    const b = e.target.closest('button');
    if (!b) return;
    const r = list.find(x => x.id === +(b.dataset.cedit || b.dataset.cdel));
    if (!r) return;
    if (b.dataset.cedit) return edit(r);
    if (!await confirmBox(`Supprimer définitivement « ${r.name} » ? Elle disparaîtra aussi des collections des joueurs.`, 'Supprimer')) return;
    const res = await rpc('admin_delete_rider', { p_id: r.id });
    if (res.ok) { toast('Carte supprimée.', 'ok'); reload(); }
  };
  draw();
}

/* =====================================================================
   CALENDRIER DE L'AVENT
   ===================================================================== */
const ADV_ICON = { coins: '💰', booster: '📦', ephemeral: '✨', card: '🃏' };

async function loadAdvent() {
  try {
    const { data, error } = await sb.rpc('advent_status');
    if (error) throw error;
    return data;
  } catch (e) { return null; }        // migration_calendrier.sql pas encore exécuté
}

/* Case ouvrable maintenant ? */
const advCanOpen = (adv, d) => d.configured && d.unlocked && !d.claimed && (adv.catchup || d.day === adv.today_index);

function adventBanner(adv) {
  if (!adv || !adv.active) return '';
  const n = adv.days.filter(d => advCanOpen(adv, d)).length;
  return `<a class="panel advent-banner" href="#/calendrier">
    <span style="font-size:1.6rem">🎄</span><b class="grow">${esc(adv.title)}</b>
    ${n ? `<span class="pg-ready" style="position:static">${n} case${n > 1 ? 's' : ''} à ouvrir</span>` : '<span class="muted">Reviens demain !</span>'}</a>`;
}

async function pageAdvent() {
  const adv = await loadAdvent();
  if (!adv) {
    app.innerHTML = `<h1>Calendrier</h1><div class="panel"><b class="error">Le calendrier n'est pas installé.</b>
      <p class="muted" style="margin:.4rem 0 0">Exécute migration_calendrier.sql dans Supabase (SQL Editor), puis recharge cette page.</p></div>`;
    return;
  }
  if (!adv.active) {
    app.innerHTML = `<h1>${esc(adv.title)}</h1><div class="panel"><p>Le calendrier n'est pas encore ouvert. Reviens bientôt !</p></div>`;
    return;
  }
  const dayDate = n => {
    const dt = new Date(adv.start_date + 'T12:00:00');
    dt.setDate(dt.getDate() + n - 1);
    return dt.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  };
  const doorHTML = d => {
    const st = d.claimed ? 'open' : advCanOpen(adv, d) ? 'avail' : !d.configured ? 'empty' : !d.unlocked ? 'locked' : 'missed';
    const sub = st === 'avail' ? 'À ouvrir !' : st === 'locked' ? `Le ${dayDate(d.day)}` : st === 'missed' ? 'Manquée' : st === 'empty' ? 'Bientôt' : '';
    return `<button class="door ${st}" type="button" data-day="${d.day}" ${st === 'avail' ? '' : 'disabled'} aria-label="Case ${d.day}">
      <span class="door-in">${d.claimed ? `<span class="door-ico">${ADV_ICON[d.type] || '🎁'}</span><span>${esc(d.label || '')}</span>` : ''}</span>
      <span class="door-leaf"><b>${d.day}</b><small>${esc(sub)}</small></span></button>`;
  };

  app.innerHTML = `<h1>${esc(adv.title)}</h1>
    <p class="lead" id="advLead"></p>
    <div class="advent-wrap" id="advWrap"><div class="advent-grid" id="advGrid">${adv.days.map(doorHTML).join('')}</div></div>`;
  const lead = () => {
    const n = $$('.door.avail').length;
    $('#advLead').textContent = `Une case s'ouvre chaque jour à minuit (heure de Paris), du ${dayDate(1)} au ${dayDate(24)}. `
      + (n ? `${n} case${n > 1 ? 's' : ''} à ouvrir maintenant !` : 'Rien à ouvrir pour le moment : reviens demain.');
  };
  lead();

  let busy = false;
  $('#advGrid').onclick = async e => {
    const b = e.target.closest('.door.avail');
    if (!b || busy) return;
    busy = true;
    const r = await rpc('advent_claim', { p_day: +b.dataset.day });
    if (!r.ok) { busy = false; return; }
    const res = r.data;
    b.querySelector('.door-in').innerHTML = `<span class="door-ico">${ADV_ICON[res.type] || '🎁'}</span><span>${esc(res.label)}</span>`;
    b.classList.remove('avail');
    b.classList.add('open');
    b.disabled = true;
    b.querySelector('.door-leaf small').textContent = '';
    lead();
    albumCelebrate($('#advWrap'));
    await refreshProfile();
    const cards = res.cards || [];
    if (cards.length) {
      setTimeout(() => showReveal(res.type === 'card' ? 'shop' : 'eph', cards, res.label), 1100);
    } else if (res.type === 'booster') {
      toast(`${res.label} ajouté${res.label.startsWith('1 ') ? '' : 's'} à ton stock : ouvre-les depuis la Boutique.`, 'ok');
    } else {
      toast(`+ ${res.label}`, 'ok');
    }
    busy = false;
  };
}

/* ---------- Admin : réglages et contenu des 24 cases ---------- */
async function adminAdvent() {
  await loadVariants();
  let st, days, claims, ephs, ridersAll;
  try {
    [st, days, claims, ephs, ridersAll] = await Promise.all([
      q(sb.from('advent_settings').select('*').eq('id', 1).single()),
      q(sb.from('advent_days').select('*').order('day')),
      fetchAll(() => sb.from('advent_claims').select('day,user_id').order('day').order('user_id')),
      q(sb.from('ephemeral_boosters').select('id,name').order('start_date', { ascending: false })),
      fetchAll(() => sb.from('riders').select('id,name,rarity,team').order('name').order('id')),
    ]);
  } catch (e) {
    app.innerHTML = `<h1>Administration</h1>${adminTabs('calendrier')}
      <div class="panel"><b class="error">Calendrier introuvable.</b>
      <p class="muted" style="margin:.4rem 0 0">Exécute migration_calendrier.sql dans Supabase (SQL Editor), puis recharge cette page. Détail : ${esc(e.message || e)}</p></div>`;
    return;
  }
  const byDay = new Map(days.map(d => [d.day, d]));
  const claimCount = new Map();
  claims.forEach(c => claimCount.set(c.day, (claimCount.get(c.day) || 0) + 1));

  const describe = d => {
    if (!d) return 'Vide';
    if (d.reward_type === 'coins') return `${Number(d.amount).toLocaleString('fr-FR')} pièces`;
    if (d.reward_type === 'booster') return `${d.amount} booster${d.amount > 1 ? 's' : ''}`;
    if (d.reward_type === 'ephemeral') {
      const e = ephs.find(x => x.id === d.eph_id);
      return `${d.amount} × ${e ? e.name : '⚠ booster supprimé'}`;
    }
    const r = ridersAll.find(x => x.id === d.rider_id);
    const v = d.variant !== 'standard' ? state.variants.get(d.variant) : null;
    return `${d.amount > 1 ? d.amount + ' × ' : ''}${r ? r.name : '⚠ carte supprimée'}${v ? ' ' + v.icon : ''}`;
  };

  app.innerHTML = `<h1>Administration</h1>${adminTabs('calendrier')}
    <div class="panel"><h2>Calendrier de l'Avent</h2>
      <p class="muted">La case n° 1 s'ouvre à la date choisie, puis une case par jour (minuit, heure de Paris). Les joueurs ne voient le contenu d'une case qu'après l'avoir ouverte.</p>
      <form id="advF" class="rform">
        <div class="formgrid">
          <label>Titre<input name="title" required maxlength="60" value="${esc(st.title)}"></label>
          <label>Date de la case n° 1<input name="start" type="date" required value="${esc(st.start_date)}"></label>
        </div>
        <label style="display:flex;gap:.5rem;align-items:center"><input type="checkbox" name="active" ${st.is_active ? 'checked' : ''}> Calendrier ouvert aux joueurs</label>
        <label style="display:flex;gap:.5rem;align-items:center"><input type="checkbox" name="catchup" ${st.allow_catchup ? 'checked' : ''}> Les joueurs peuvent ouvrir les cases des jours passés</label>
        <p id="advErr" class="error" role="alert"></p>
        <div class="row"><button class="btn primary" type="submit">Enregistrer les réglages</button>
          <button class="btn danger" type="button" id="advReset">Refermer toutes les cases (test)</button></div>
      </form></div>
    <div class="panel"><h2>Les 24 cases</h2>
      <p class="muted" id="advSum"></p>
      <div class="adv-admin" id="advGrid"></div></div>`;

  const drawGrid = () => {
    const empty = [];
    $('#advGrid').innerHTML = Array.from({ length: 24 }, (_, i) => {
      const n = i + 1, d = byDay.get(n), c = claimCount.get(n) || 0;
      if (!d) empty.push(n);
      return `<button class="adv-cell ${d ? '' : 'vide'}" type="button" data-day="${n}"><b>${n}</b>
        <span>${esc(describe(d))}</span><small>${c} ouverture${c > 1 ? 's' : ''}</small></button>`;
    }).join('');
    $('#advSum').textContent = empty.length
      ? `${24 - empty.length} / 24 cases remplies. Cases vides : ${empty.join(', ')}. Clique sur une case pour choisir son lot.`
      : 'Les 24 cases sont remplies. Clique sur une case pour modifier son lot.';
  };

  $('#advF').onsubmit = async e => {
    e.preventDefault();
    const f = e.target, err = $('#advErr');
    err.textContent = '';
    const title = f.elements['title'].value.trim(), start = f.elements['start'].value;
    if (!title || !start) { err.textContent = 'Le titre et la date sont obligatoires.'; return; }
    const patch = { title, start_date: start, is_active: f.elements['active'].checked, allow_catchup: f.elements['catchup'].checked };
    const { error } = await sb.from('advent_settings').update(patch).eq('id', 1);
    if (error) { err.textContent = error.message; return; }
    st = { ...st, ...patch };
    toast('Réglages enregistrés.', 'ok');
  };
  $('#advReset').onclick = async () => {
    if (!await confirmBox('Refermer toutes les cases pour tous les joueurs ? Les lots déjà reçus ne sont pas repris.', 'Refermer')) return;
    const r = await rpc('admin_advent_reset');
    if (r.ok) { claimCount.clear(); drawGrid(); toast(`${r.data} ouverture${r.data > 1 ? 's' : ''} effacée${r.data > 1 ? 's' : ''}.`, 'ok'); }
  };

  /* Choix du lot d'une case */
  const editDay = n => {
    const d = byDay.get(n);
    let rid = d?.rider_id ?? null;
    const vOpts = [...state.variants.values()].map(v => `<option value="${esc(v.key)}" ${d?.variant === v.key ? 'selected' : ''}>${esc(v.icon)} ${esc(v.label)}</option>`).join('');
    const m = openModal(`<h3>Case n° ${n}</h3>
      <form id="dayF" class="rform">
        <label>Type de lot<select name="type">
          <option value="coins">💰 Pièces</option>
          <option value="booster">📦 Boosters (ajoutés au stock du joueur)</option>
          <option value="ephemeral">✨ Boosters éphémères (ouverts tout de suite)</option>
          <option value="card">🃏 Une carte précise</option></select></label>
        <label>Quantité<input name="amount" type="number" min="1" step="1" required value="${d ? d.amount : 1}"></label>
        <div id="advEphF"><label>Booster éphémère<select name="eph">${ephs.length
          ? ephs.map(e => `<option value="${esc(e.id)}" ${d?.eph_id === e.id ? 'selected' : ''}>${esc(e.name)}</option>`).join('')
          : '<option value="">Aucun booster éphémère créé</option>'}</select></label></div>
        <div id="advCardF">
          <label>Rechercher une carte<input id="advQ" autocomplete="off" placeholder="Nom"></label>
          <select id="advList" size="6" style="width:100%;margin:.4rem 0" aria-label="Cartes"></select>
          <label>Version<select name="variant"><option value="standard">Normale</option>${vOpts}</select></label>
          <p class="muted" id="advPick" style="margin:.3rem 0 0"></p>
        </div>
        <p class="muted" id="advHint" style="margin:0"></p>
        <p id="dayErr" class="error" role="alert"></p>
        <div class="row"><button type="button" class="btn" data-x>Annuler</button>
          ${d ? '<button type="button" class="btn danger" id="dayDel">Vider la case</button>' : ''}
          <button type="submit" class="btn primary">Enregistrer</button></div>
      </form>`);
    const f = $('#dayF', m.box);
    f.elements['type'].value = d?.reward_type || 'booster';

    const HINT = {
      coins: 'Les pièces sont créditées tout de suite.',
      booster: 'Les boosters arrivent dans le stock du joueur, qui les ouvre depuis la Boutique.',
      ephemeral: 'Le joueur ouvre ces boosters à l\'instant, avec la composition du booster choisi (cartes Winter, etc.).',
      card: 'Pour une version Winter, la carte doit faire partie de cette collection (Admin > Collections).',
    };
    const sync = () => {
      const t = f.elements['type'].value;
      $('#advEphF', m.box).hidden = t !== 'ephemeral';
      $('#advCardF', m.box).hidden = t !== 'card';
      $('#advHint', m.box).textContent = HINT[t] || '';
    };
    const drawList = () => {
      const fq = nameKey($('#advQ', m.box).value);
      const list = ridersAll.filter(r => !fq || nameKey(r.name).includes(fq)).slice(0, 200);
      $('#advList', m.box).innerHTML = list.length
        ? list.map(r => `<option value="${r.id}" ${r.id === rid ? 'selected' : ''}>${esc(r.name)} · ${esc(RARITY[r.rarity]?.label || r.rarity)}</option>`).join('')
        : '<option value="" disabled>Aucun résultat</option>';
    };
    const showPick = () => {
      const r = ridersAll.find(x => x.id === rid);
      $('#advPick', m.box).textContent = r ? `Carte choisie : ${r.name}` : 'Aucune carte choisie.';
    };
    f.elements['type'].onchange = sync;
    $('#advQ', m.box).oninput = drawList;
    $('#advList', m.box).onchange = e => { rid = +e.target.value || null; showPick(); };
    sync(); drawList(); showPick();
    $('[data-x]', m.box).onclick = m.close;

    const del = $('#dayDel', m.box);
    if (del) del.onclick = async () => {
      const { error } = await sb.from('advent_days').delete().eq('day', n);
      if (error) { $('#dayErr', m.box).textContent = error.message; return; }
      byDay.delete(n);
      drawGrid(); m.close();
      toast(`Case ${n} vidée.`, 'ok');
    };

    f.onsubmit = async ev => {
      ev.preventDefault();
      const err = $('#dayErr', m.box);
      err.textContent = '';
      const type = f.elements['type'].value;
      const amount = Number(f.elements['amount'].value);
      const max = type === 'coins' ? 1000000 : type === 'booster' ? 100 : 10;
      if (!Number.isInteger(amount) || amount < 1 || amount > max) { err.textContent = `Quantité invalide (1 à ${max.toLocaleString('fr-FR')}).`; return; }
      const eph = f.elements['eph'].value;
      const variant = f.elements['variant'].value;
      if (type === 'ephemeral' && !eph) { err.textContent = 'Crée d\'abord un booster éphémère (onglet Boutique).'; return; }
      if (type === 'card') {
        if (!rid) { err.textContent = 'Choisis une carte dans la liste.'; return; }
        if (variant !== 'standard' && !state.variantImg.has(`${variant}:${rid}`)) {
          err.textContent = 'Cette carte n\'existe pas dans cette collection (Admin > Collections > Coureurs).';
          return;
        }
      }
      const row = {
        day: n, reward_type: type, amount,
        eph_id: type === 'ephemeral' ? eph : null,
        rider_id: type === 'card' ? rid : null,
        variant: type === 'card' ? variant : 'standard',
      };
      const btn = $('[type="submit"]', f); btn.disabled = true;
      const { data, error } = await sb.from('advent_days').upsert(row).select().single();
      btn.disabled = false;
      if (error) { err.textContent = error.message; return; }
      byDay.set(n, data);
      drawGrid(); m.close();
      toast(`Case ${n} enregistrée.`, 'ok');
    };
  };
  $('#advGrid').onclick = e => {
    const c = e.target.closest('[data-day]');
    if (c) editDay(+c.dataset.day);
  };
  drawGrid();
}
