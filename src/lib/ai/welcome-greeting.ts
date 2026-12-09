/**
 * Welcome "Baat Krein" voice greeting — gender inference + greeting text.
 *
 * When a customer taps "Baat Krein" on the welcome message, the AI
 * answers with a one-time forced voice-note greeting in a
 * gender-matched Gemini voice. Gender is inferred from the customer's
 * WhatsApp display name (`contacts.name` — see the note at the bottom
 * of this file). The per-chat voice mode stays `automatic`; this
 * greeting is the one forced-voice reply, and the existing voice lock
 * (`conversation_voice_settings.resolved_voice`) then keeps that
 * gender for future voice replies.
 *
 * Pure module — no DB imports, no network, no Supabase — so the
 * dispatcher can import it freely and the heuristic is fully
 * unit-testable (see `welcome-greeting.test.ts`).
 *
 * Voice names come from `@/lib/experience/tts` (`DEFAULT_TTS_VOICE`
 * = 'Fenrir', `GEMINI_FEMALE_VOICE` = 'Aoede'), the single source of
 * truth — nothing is hardcoded here a second time. ElevenLabs is OFF
 * and plays no part in this module.
 */

import { DEFAULT_TTS_VOICE, GEMINI_FEMALE_VOICE } from '@/lib/experience/tts';

export type InferredGender = 'male' | 'female';

/**
 * The user's exact male greeting, word for word. Do not edit the
 * wording — it is what the user dictated (2026-12-09).
 */
export const MALE_WELCOME_GREETING =
  'Assalam-o-Alaikum, kya haal hai? Haan sir, kis cheez ke baare mein help chahiye?';

/**
 * Female greeting: the same two sentences with the address changed
 * from "sir" to "ji". "Ji" is the respectful address a Pakistani
 * shopkeeper actually uses with a female customer on WhatsApp —
 * warm and polite without the stiff, English-formal "ma'am", which
 * reads like a call-centre script in this audience. "Sir" is NEVER
 * used for a woman.
 */
export const FEMALE_WELCOME_GREETING =
  'Assalam-o-Alaikum, kya haal hai? Haan ji, kis cheez ke baare mein help chahiye?';

/** Greeting text for a known gender. */
export function welcomeVoiceGreeting(gender: InferredGender): string {
  return gender === 'female' ? FEMALE_WELCOME_GREETING : MALE_WELCOME_GREETING;
}

/**
 * Gemini voice name for a known gender, reusing the canonical
 * constants from `@/lib/experience/tts` (male → Fenrir, the account
 * default; female → Aoede). The dispatcher passes the result to the
 * Gemini TTS call and stores it as the conversation's locked voice.
 */
export function geminiVoiceForGender(gender: InferredGender): string {
  return gender === 'female' ? GEMINI_FEMALE_VOICE : DEFAULT_TTS_VOICE;
}

/**
 * One-shot convenience for the dispatcher: infer the gender from a
 * display name and, when it is known, return the greeting text and
 * the Gemini voice name together. Returns `null` when the gender is
 * unknown — the caller then falls back to the default voice and a
 * gender-neutral greeting instead of guessing.
 */
export function welcomeGreetingForDisplayName(
  displayName: string | null | undefined
): { gender: InferredGender; text: string; voiceName: string } | null {
  const gender = inferGenderFromDisplayName(displayName);
  if (!gender) return null;
  return {
    gender,
    text: welcomeVoiceGreeting(gender),
    voiceName: geminiVoiceForGender(gender),
  };
}

// ============================================================
// Gender inference from a display name
// ============================================================

/**
 * Rule order (first match wins; anything unmatched → `null`, i.e.
 * "unknown — use the default voice, never guess"):
 *
 *   1. No usable input (null / undefined / empty / digits / emoji
 *      only / a single letter) → null.
 *   2. A gendered title as the first token: "Mr" → male;
 *      "Mrs" / "Ms" / "Miss" → female.
 *   3. Leading non-gendered titles are stripped ("Dr", "Haji",
 *      "Chaudhry", "Sheikh", …) and the next token is examined.
 *   4. Strong markers on the first name token: "Muhammad" and its
 *      spellings, "Abdul"/"Abd", "Syed" → male; "Syeda", "Bibi",
 *      "Umm"/"Umme" → female. (Muhammad as a first name is an
 *      overwhelmingly strong male signal in Pakistan; "Syeda" is
 *      its female counterpart.)
 *   5. Exact match of the first name token against the male / female
 *      first-name lists (Latin and Urdu script).
 *   6. Otherwise → null.
 *
 * Deliberately NOT used: suffix patterns (e.g. "-a ⇒ female" —
 * "Mustafa" and "Hamza" are male), popularity guesses, or the
 * second/third name token. Only the FIRST name token decides:
 * a display name whose first token is a family name ("Khan Ahmed")
 * returns null rather than a wrong gender.
 *
 * The lists are common Pakistani/Urdu first names, kept honest:
 * a name is listed only when it is unambiguously gendered in this
 * audience. Unisex names ("Noor", "Naseem", "Shamim", "Gul") are
 * left OUT on purpose — they resolve to null, not to a guess.
 */

// Gendered titles, checked on the first token before anything else.
const MALE_TITLE_TOKENS = new Set(['mr']);
const FEMALE_TITLE_TOKENS = new Set(['mrs', 'ms', 'miss']);

// Non-gendered leading titles/honorifics: stripped, then the next
// token decides. ("Haji"/"Hajjan" are gendered in real life, but
// stripping is the safer play: "Haji Bilal" still resolves male
// from "Bilal", and a bare "Haji" resolves to null, not a guess.)
const STRIPPED_TITLE_TOKENS = new Set([
  'dr',
  'doctor',
  'prof',
  'professor',
  'haji',
  'hajjan',
  'hafiz',
  'hafiza',
  'qari',
  'qaria',
  'maulana',
  'mufti',
  'ch',
  'chaudhry',
  'chaudhary',
  'sheikh',
  'shaikh',
  'begum',
  'eng',
  'engr',
  'engineer',
  'ustad',
  'sardar',
]);

// Strong first-token markers (see rule 4 above).
const STRONG_MALE_MARKERS = new Set([
  'muhammad',
  'mohammad',
  'mohammed',
  'mohamed',
  'mohd',
  'md',
  'abdul',
  'abd',
  'syed',
  // Urdu script
  'محمد',
  'عبد',
  'سید',
]);
const STRONG_FEMALE_MARKERS = new Set([
  'syeda',
  'bibi',
  'umm',
  'umme',
  // Urdu script
  'سیدہ',
  'ام',
]);

// Common Pakistani/Urdu male first names (Latin script). Every entry
// is a well-known, unambiguously male given name in this audience.
const MALE_FIRST_NAMES = new Set([
  'ahmed',
  'ahmad',
  'ali',
  'bilal',
  'usman',
  'osman',
  'hassan',
  'hasan',
  'hussain',
  'husain',
  'hamza',
  'umar',
  'omar',
  'abdullah',
  'arslan',
  'arsalan',
  'ahsan',
  'asad',
  'adeel',
  'adil',
  'aamir',
  'amir',
  'kashif',
  'imran',
  'faisal',
  'fahad',
  'fahd',
  'farhan',
  'haroon',
  'haris',
  'harris',
  'ibrahim',
  'ismail',
  'junaid',
  'kamran',
  'khalid',
  'khurram',
  'majid',
  'mansoor',
  'naveed',
  'noman',
  'owais',
  'awais',
  'qasim',
  'raheel',
  'raza',
  'rizwan',
  'saad',
  'salman',
  'shahid',
  'shahzad',
  'shehzad',
  'sohail',
  'tariq',
  'tayyab',
  'tayyeb',
  'umair',
  'waqas',
  'yasir',
  'zain',
  'zeeshan',
  'zaid',
  'daniyal',
  'danish',
  'talha',
  'waleed',
  'yahya',
  'yousuf',
  'yusuf',
  'zakaria',
  'ayaan',
  'rayan',
  'rayyan',
  'musa',
  'isa',
  'sulaiman',
  'suleman',
  'nabeel',
  'nasir',
  'rafay',
  'anas',
  'azhar',
  'babar',
  'basit',
  'dawood',
  'dawud',
  'ejaz',
  'fawad',
  'haider',
  'hammad',
  'javed',
  'jawad',
  'maaz',
  'moeen',
  'muneeb',
  'nadeem',
  'naeem',
  'rashid',
  'rauf',
  'sabir',
  'sajid',
  'sami',
  'shafiq',
  'sheraz',
  'shiraz',
  'subhan',
  'tahir',
  'tauqeer',
  'toqeer',
  'waseem',
  'zafar',
  'zohaib',
  'ehsan',
  'haseeb',
  'irfan',
  'luqman',
  'mudassar',
  'mudasir',
  'sarfaraz',
  'shakeel',
  'tanveer',
  'wahid',
  'zaki',
  'zulfiqar',
  'zulqarnain',
  'azan',
  'huzaifa',
  'saif',
  'saifullah',
  'shahbaz',
  'safdar',
  'akhtar',
  'anwar',
  'ashfaq',
  'aftab',
  'alamgir',
  'altaf',
  'amjad',
  'arif',
  'asif',
  'aslam',
  'ayaz',
  'barkat',
  'fareed',
  'farid',
  'ghani',
  'habib',
  'haleem',
  'kareem',
  'latif',
  'mahmood',
  'mehmood',
  'mukhtar',
  'nazeer',
  'qadeer',
  'rahim',
  'sadiq',
  'saleem',
  'salim',
  'shafqat',
  'siddiq',
  'wahab',
  'yaseen',
  'yasin',
  'sardar',
  'ateeq',
  'shoaib',
  'shahzaib',
  'ubaid',
  'umer',
  'usama',
  'osama',
]);

// Common Pakistani/Urdu female first names (Latin script). Every
// entry is a well-known, unambiguously female given name in this
// audience. Unisex names are deliberately absent (see header note).
const FEMALE_FIRST_NAMES = new Set([
  'ayesha',
  'aisha',
  'fatima',
  'sana',
  'maryam',
  'mariam',
  'zainab',
  'amina',
  'amna',
  'hira',
  'iqra',
  'areeba',
  'mahnoor',
  'sadia',
  'samina',
  'shazia',
  'rabia',
  'saba',
  'nadia',
  'nida',
  'hina',
  'farah',
  'khadija',
  'hafsa',
  'ruqayya',
  'ruqaiya',
  'sumaira',
  'bushra',
  'asma',
  'naila',
  'nasreen',
  'parveen',
  'shabana',
  'shagufta',
  'tahira',
  'yasmin',
  'zoya',
  'alina',
  'anam',
  'arooj',
  'bisma',
  'dua',
  'eman',
  'fiza',
  'hania',
  'hoor',
  'ilsa',
  'javeria',
  'kinza',
  'laiba',
  'maham',
  'malaika',
  'maha',
  'manahil',
  'maria',
  'mehwish',
  'minahil',
  'nimra',
  'ramsha',
  'rania',
  'rida',
  'rimsha',
  'rukhsar',
  'sajal',
  'saira',
  'sarah',
  'sara',
  'sidra',
  'tayyaba',
  'tooba',
  'urooj',
  'warda',
  'yusra',
  'zara',
  'zunaira',
  'aiman',
  'aleena',
  'alisha',
  'anaya',
  'areej',
  'asifa',
  'atiya',
  'azra',
  'beenish',
  'bilqis',
  'chandni',
  'durdana',
  'fareeda',
  'farzana',
  'fouzia',
  'ghazala',
  'huma',
  'humaira',
  'iffat',
  'irum',
  'jamila',
  'kaneez',
  'kiran',
  'kubra',
  'kulsoom',
  'laila',
  'layla',
  'lubna',
  'mahwish',
  'mehnaz',
  'memoona',
  'munazza',
  'muskan',
  'nabeela',
  'nagina',
  'nargis',
  'nazia',
  'neelam',
  'noreen',
  'nusrat',
  'raheela',
  'razia',
  'rehana',
  'saima',
  'salma',
  'samia',
  'samreen',
  'sehrish',
  'shahnaz',
  'shama',
  'shaista',
  'shireen',
  'sofia',
  'sophia',
  'sultana',
  'tehmina',
  'uzma',
  'wajiha',
  'yumna',
  'zeba',
  'zeenat',
  'zohra',
  'afsheen',
  'ambreen',
  'anila',
  'farhat',
  'gulnaz',
  'hajra',
  'komal',
  'mahjabeen',
  'nazish',
  'shabnam',
  'tasnim',
  'uroosa',
  'wania',
  'yashfa',
]);

// Urdu-script male first names (same honesty rule as the Latin lists).
const MALE_FIRST_NAMES_URDU = new Set([
  'احمد',
  'علی',
  'بلال',
  'عثمان',
  'حسن',
  'حسین',
  'حمزہ',
  'عمر',
  'عبداللہ',
  'ارسلان',
  'احسن',
  'اسد',
  'عدیل',
  'عادل',
  'عامر',
  'کاشف',
  'عمران',
  'فیصل',
  'فہد',
  'فرحان',
  'ہارون',
  'حارث',
  'ابراہیم',
  'اسماعیل',
  'جنید',
  'کامران',
  'خالد',
  'ماجد',
  'منصور',
  'نوید',
  'نعمان',
  'اویس',
  'قاسم',
  'رضوان',
  'سعد',
  'سلمان',
  'شاہد',
  'شہزاد',
  'سہیل',
  'طارق',
  'طیب',
  'عمیر',
  'وقاص',
  'یاسر',
  'زین',
  'ذیشان',
  'زید',
  'دانیال',
  'دانش',
  'طلحہ',
  'ولید',
  'یحییٰ',
  'یحیی',
  'یوسف',
  'زکریا',
  'موسیٰ',
  'عیسیٰ',
  'سلیمان',
  'نبیل',
  'ناصر',
  'انس',
  'اظہر',
  'بابر',
  'داؤد',
  'فواد',
  'حیدر',
  'حماد',
  'جاوید',
  'جواد',
  'معاذ',
  'منیب',
  'ندیم',
  'نعیم',
  'راشد',
  'ساجد',
  'سمیع',
  'طاہر',
  'وسیم',
  'ظفر',
  'زہیب',
  'احسان',
  'حسیب',
  'عرفان',
  'لقمان',
  'مدثر',
  'شکیل',
  'تنویر',
  'وحید',
  'زکی',
  'ذوالفقار',
  'حذیفہ',
  'سیف',
  'شہباز',
  'صفدر',
  'اختر',
  'انور',
  'آفتاب',
  'الطاف',
  'امجد',
  'عارف',
  'آصف',
  'اسلم',
  'ایاز',
  'فرید',
  'حبیب',
  'کریم',
  'لطیف',
  'محمود',
  'مختار',
  'نذیر',
  'رحیم',
  'صادق',
  'سلیم',
  'شفقت',
  'صدیق',
  'یاسین',
]);

// Urdu-script female first names (same honesty rule as the Latin lists).
const FEMALE_FIRST_NAMES_URDU = new Set([
  'عائشہ',
  'فاطمہ',
  'ثنا',
  'مریم',
  'زینب',
  'آمنہ',
  'امنہ',
  'ہرا',
  'اقرا',
  'اریبہ',
  'ماہنور',
  'سعدیہ',
  'سمینہ',
  'شازیہ',
  'رابعہ',
  'صبا',
  'نادیہ',
  'ندا',
  'حنا',
  'فرح',
  'خدیجہ',
  'حفصہ',
  'رقیہ',
  'سمیرا',
  'بشریٰ',
  'اسماء',
  'نائلہ',
  'نسرین',
  'پروین',
  'شبانہ',
  'شگفتہ',
  'طاہرہ',
  'یاسمین',
  'زویا',
  'علینہ',
  'انعم',
  'عروج',
  'بسمہ',
  'دعا',
  'ایمان',
  'فضا',
  'ہانیہ',
  'حور',
  'جویریہ',
  'کنزہ',
  'لائبہ',
  'ماہم',
  'ملائکہ',
  'ماہا',
  'مناہل',
  'ماریہ',
  'مہوش',
  'نمرہ',
  'رمشہ',
  'رانیہ',
  'رمشا',
  'رخسار',
  'سجل',
  'سائرہ',
  'سارہ',
  'سدرہ',
  'طیبہ',
  'طوبیٰ',
  'طوبی',
  'وردہ',
  'یسریٰ',
  'زارا',
  'زنیرہ',
  'ایمن',
  'علینا',
  'علیشہ',
  'انایہ',
  'اریج',
  'آصفہ',
  'عطیہ',
  'عذرا',
  'بینش',
  'بلقیس',
  'چاندنی',
  'فریدہ',
  'فرزانہ',
  'فوزیہ',
  'غزالہ',
  'ہما',
  'حمیرا',
  'عفت',
  'ارم',
  'جمیلہ',
  'کنیز',
  'کرن',
  'کبریٰ',
  'کلثوم',
  'لیلیٰ',
  'لبنیٰ',
  'مہناز',
  'میمونہ',
  'منزہ',
  'مسکان',
  'نبیلہ',
  'نگینہ',
  'نرگس',
  'نازیہ',
  'نیلم',
  'نورین',
  'نصرت',
  'راحیلہ',
  'رضیہ',
  'ریحانہ',
  'صائمہ',
  'سلمیٰ',
  'سامیہ',
  'سمرین',
  'سحرش',
  'شہناز',
  'شمع',
  'شائستہ',
  'شیریں',
  'صوفیہ',
  'سلطانہ',
  'تہمینہ',
  'عظمیٰ',
  'وجیہہ',
  'یمنیٰ',
  'زیبا',
  'زینت',
  'زہرہ',
  'افشین',
  'عنبرین',
]);

/**
 * Split a display name into lowercase first-name tokens. Anything
 * that is not a letter (Unicode) becomes a separator, so emojis,
 * punctuation, digits and phone numbers all vanish; "Mr. Bilal 🌟"
 * tokenizes to ["mr", "bilal"]. Urdu/Arabic letters survive
 * (`\p{L}` covers them).
 */
function tokenize(displayName: string): string[] {
  return displayName
    .toLowerCase()
    .replace(/[^\p{L}\p{M}]+/gu, ' ')
    .split(' ')
    .filter(Boolean);
}

/**
 * Infer a customer's gender from their WhatsApp display name.
 *
 * Returns `'male'` / `'female'` when the first name token is known,
 * otherwise `null` — unknown, ambiguous, unisex, a business name, a
 * phone number, a single letter, or an empty name. `null` means
 * "use the default voice, never guess": the dispatcher must not
 * treat it as male.
 *
 * Rule order: gendered title → strip non-gendered titles → strong
 * markers → exact first-name list match → null. See the header
 * comment for the full rationale.
 */
export function inferGenderFromDisplayName(
  displayName: string | null | undefined
): InferredGender | null {
  if (!displayName) return null;
  const tokens = tokenize(displayName);
  if (tokens.length === 0) return null;

  // Rule 2 — gendered title as the first token.
  if (MALE_TITLE_TOKENS.has(tokens[0])) return 'male';
  if (FEMALE_TITLE_TOKENS.has(tokens[0])) return 'female';

  // Rule 3 — strip leading non-gendered titles, then re-examine.
  let first = tokens[0];
  let index = 0;
  while (index < tokens.length && STRIPPED_TITLE_TOKENS.has(tokens[index])) {
    index++;
  }
  if (index >= tokens.length) return null;
  first = tokens[index];

  // Rule 4 — strong markers.
  if (STRONG_MALE_MARKERS.has(first)) return 'male';
  if (STRONG_FEMALE_MARKERS.has(first)) return 'female';

  // A single letter (initials, "M") is not a name.
  if (first.length < 2) return null;

  // Rule 5 — exact first-name list match (Latin + Urdu script).
  if (MALE_FIRST_NAMES.has(first) || MALE_FIRST_NAMES_URDU.has(first)) {
    return 'male';
  }
  if (FEMALE_FIRST_NAMES.has(first) || FEMALE_FIRST_NAMES_URDU.has(first)) {
    return 'female';
  }

  // Rule 6 — unknown. Never guess.
  return null;
}

// ============================================================
// Display-name source (for the dispatcher worker — read-only note)
// ============================================================
//
// The customer's WhatsApp display name lives in `contacts.name`.
// The inbound webhook fills it from Meta's `contacts[].profile.name`
// via `identityDisplayName()` (`src/lib/whatsapp/wa-identity.ts`):
// profile name first, then the WhatsApp username, then the phone,
// then the BSUID — and it refreshes the stored name on later
// inbound messages when Meta supplies a newer profile name
// (`contactIdentityPatch` in `src/app/api/whatsapp/webhook/route.ts`).
// `contacts.wa_username` is only the WhatsApp username handle
// (no `@`) — a FALLBACK when the customer has no profile name, not
// the display name. The dispatcher should therefore read
// `contacts.name` for the conversation's contact (one select by
// `contactId`, which the auto-reply dispatcher already has in hand)
// and pass it to `inferGenderFromDisplayName()`. Caveat: a hand-edited
// `contacts.name` (an agent renamed the contact in the inbox) or a
// name that is just the username/phone fallback will be inferred
// from as-is — both cases mostly resolve to `null` (default voice),
// which is the safe outcome.
