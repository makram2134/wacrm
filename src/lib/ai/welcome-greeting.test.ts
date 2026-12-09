import { describe, it, expect } from 'vitest';
import {
  inferGenderFromDisplayName,
  welcomeVoiceGreeting,
  geminiVoiceForGender,
  welcomeGreetingForDisplayName,
  FEMALE_WELCOME_GREETING,
  MALE_WELCOME_GREETING,
} from './welcome-greeting';
import { DEFAULT_TTS_VOICE, GEMINI_FEMALE_VOICE } from '@/lib/experience/tts';

describe('inferGenderFromDisplayName — male names', () => {
  it.each([
    'Muhammad Arslan',
    'Mohammad Ali',
    'Mohammed Bilal',
    'Ahmed Raza',
    'Bilal Ahmed',
    'Usman Ghani',
    'Hamza Tariq',
    'Umar Farooq',
    'Abdullah Khan',
    'Abdul Rahman',
    'Syed Ali Raza',
    'Hassan Javed',
    'Zain Malik',
    'Daniyal Ahmed',
    'محمد ارسلان',
    'احمد رضا',
    'علی حسن',
    'بلال احمد',
  ])('%s → male', (name) => {
    expect(inferGenderFromDisplayName(name)).toBe('male');
  });
});

describe('inferGenderFromDisplayName — female names', () => {
  it.each([
    'Fatima Zahra',
    'Ayesha Khan',
    'Maryam Nawaz',
    'Zainab Ali',
    'Sana Iqbal',
    'Hira Shahid',
    'Mahnoor Fatima',
    'Syeda Fatima',
    'Amina Bibi',
    'Umm-e-Kulsoom',
    'فاطمہ زہرا',
    'عائشہ خان',
    'مریم نواز',
    'ثنا اقبال',
  ])('%s → female', (name) => {
    expect(inferGenderFromDisplayName(name)).toBe('female');
  });
});

describe('inferGenderFromDisplayName — unknown / ambiguous / unisex → null', () => {
  it.each([
    'Noor',
    'Alex',
    'AH Vision',
    '',
    'M',
    '   ',
    '+92 300 1234567',
    'Khan Ahmed',
    '🌟✨',
    'Noor Fatima', // unisex first token: never guess, even with a female second token
    'Shop Owner',
    'Customer',
  ])('%s → null', (name) => {
    expect(inferGenderFromDisplayName(name)).toBeNull();
  });

  it('null / undefined → null', () => {
    expect(inferGenderFromDisplayName(null)).toBeNull();
    expect(inferGenderFromDisplayName(undefined)).toBeNull();
  });
});

describe('inferGenderFromDisplayName — titles and emoji', () => {
  it.each([
    ['Mr. Bilal 🌟', 'male'],
    ['Mrs. Sana', 'female'],
    ['Ms. Ayesha', 'female'],
    ['Miss Fatima', 'female'],
    ['Dr. Ahmed Raza', 'male'],
    ['Dr. Ayesha Khan', 'female'],
    ['Haji Bilal', 'male'],
    ['Ch. Bilal Ahmed', 'male'],
    ['Chaudhry Usman', 'male'],
    ['🌟 Bilal 🌟', 'male'],
    ['✨ Fatima ✨', 'female'],
  ] as [string, 'male' | 'female'][])('%s → %s', (name, gender) => {
    expect(inferGenderFromDisplayName(name)).toBe(gender);
  });

  it('a bare non-gendered title with no name → null', () => {
    expect(inferGenderFromDisplayName('Dr.')).toBeNull();
    expect(inferGenderFromDisplayName('Haji')).toBeNull();
  });

  it('a bare gendered title still signals gender (that is what the title means)', () => {
    expect(inferGenderFromDisplayName('Mr.')).toBe('male');
    expect(inferGenderFromDisplayName('Mrs.')).toBe('female');
  });
});

describe('welcomeVoiceGreeting — greeting texts', () => {
  it('male greeting is the user’s exact words', () => {
    expect(welcomeVoiceGreeting('male')).toBe(
      'Assalam-o-Alaikum, kya haal hai? Haan sir, kis cheez ke baare mein help chahiye?'
    );
    expect(MALE_WELCOME_GREETING).toBe(
      'Assalam-o-Alaikum, kya haal hai? Haan sir, kis cheez ke baare mein help chahiye?'
    );
  });

  it('female greeting never says "sir"', () => {
    expect(welcomeVoiceGreeting('female')).toBe(
      'Assalam-o-Alaikum, kya haal hai? Haan ji, kis cheez ke baare mein help chahiye?'
    );
    expect(FEMALE_WELCOME_GREETING).not.toContain('sir');
    expect(FEMALE_WELCOME_GREETING).toContain('Haan ji');
  });

  it('both greetings open with the same salaam', () => {
    expect(MALE_WELCOME_GREETING.startsWith('Assalam-o-Alaikum')).toBe(true);
    expect(FEMALE_WELCOME_GREETING.startsWith('Assalam-o-Alaikum')).toBe(true);
  });
});

describe('geminiVoiceForGender — canonical voice names', () => {
  it('male → the account default voice (Fenrir)', () => {
    expect(geminiVoiceForGender('male')).toBe(DEFAULT_TTS_VOICE);
    expect(geminiVoiceForGender('male')).toBe('Fenrir');
  });

  it('female → the female Gemini voice (Aoede)', () => {
    expect(geminiVoiceForGender('female')).toBe(GEMINI_FEMALE_VOICE);
    expect(geminiVoiceForGender('female')).toBe('Aoede');
  });
});

describe('welcomeGreetingForDisplayName — dispatcher convenience', () => {
  it('known male name → greeting + Fenrir', () => {
    expect(welcomeGreetingForDisplayName('Ahmed Raza')).toEqual({
      gender: 'male',
      text: MALE_WELCOME_GREETING,
      voiceName: 'Fenrir',
    });
  });

  it('known female name → greeting + Aoede', () => {
    expect(welcomeGreetingForDisplayName('Fatima Zahra')).toEqual({
      gender: 'female',
      text: FEMALE_WELCOME_GREETING,
      voiceName: 'Aoede',
    });
  });

  it('unknown name → null (caller falls back to the default voice)', () => {
    expect(welcomeGreetingForDisplayName('Noor')).toBeNull();
    expect(welcomeGreetingForDisplayName('AH Vision')).toBeNull();
    expect(welcomeGreetingForDisplayName(null)).toBeNull();
  });
});
