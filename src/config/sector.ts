/**
 * Z22: the seven sector questions to the owner (source 'sector_voice'), in the owner's language. Answers become rules.
 * The first one carries «Можно ответить голосовым».
 */
type L = 'ru' | 'he' | 'en';
export const SECTOR_QUESTIONS: Array<Record<L, string>> = [
  { ru: 'Кто ваш лучший клиент, а кто «не ваш»?\nМожно ответить голосовым.', he: 'מי הלקוח הכי טוב שלך, ומי "לא שלך"?\nאפשר לענות בהודעה קולית.', en: 'Who is your best client, and who is "not yours"?\nYou can answer with a voice message.' },
  { ru: 'Что у вас чаще всего спрашивают перед покупкой? Ответьте так, как отвечаете клиенту.', he: 'מה הכי שואלים אותך לפני קנייה? ענה/י כמו שאת/ה עונה ללקוח.', en: 'What do people ask you most before buying? Answer the way you answer a client.' },
  { ru: 'Что вы отвечаете на «дорого» и «я подумаю»?', he: 'מה את/ה עונה על "יקר" ועל "אני אחשוב על זה"?', en: 'What do you answer to "too expensive" and "I\'ll think about it"?' },
  { ru: 'Что вы обязательно узнаёте до того, как назвать цену?', he: 'מה את/ה חייב/ת לברר לפני שאת/ה אומר/ת מחיר?', en: 'What do you always find out before you name a price?' },
  { ru: 'Какой первый шаг вы хотите от нового клиента?', he: 'מה הצעד הראשון שאת/ה רוצה מלקוח חדש?', en: 'What first step do you want from a new client?' },
  { ru: 'Когда клиент должен говорить лично с вами?', he: 'מתי לקוח צריך לדבר איתך אישית?', en: 'When should a client talk to you in person?' },
  { ru: 'Что вы никогда не обещаете?', he: 'מה את/ה אף פעם לא מבטיח/ה?', en: 'What do you never promise?' },
];
/** Where the generation prompts live (files, not literals in code). */
export const SECTOR_PROMPT_DIR = 'evals/instructions/sector';
/** Rules from one sector answer: at most this many; each at most RULE chars (the owner rules limit stays owner_rules_max). */
export const SECTOR_ANSWER_MAX_RULES = 3;
export const SECTOR_ANSWER_RULE_CHARS = 300;

/** Z22: attempts of the background sector match before the job gives up (the tenant keeps the template). */
export const SECTOR_MAP_MAX_ATTEMPTS = 6;
