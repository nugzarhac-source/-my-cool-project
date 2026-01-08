const express = require('express');
const path = require('path');
const multer = require('multer');
const fs = require('fs').promises;
const fsSync = require('fs');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const Tesseract = require('tesseract.js');
const { pdfToPng } = require('pdf-to-png-converter');
const sharp = require('sharp');
const { AssemblyAI } = require('assemblyai');
const vision = require('@google-cloud/vision');
const helmet = require('helmet');
const app = express();
const PORT = process.env.PORT || 3000;

// Simple logger utility
const logger = {
    info: (msg, data = '') => console.log(`[${new Date().toISOString()}] INFO: ${msg}`, data),
    error: (msg, error = '') => console.error(`[${new Date().toISOString()}] ERROR: ${msg}`, error),
    warn: (msg, data = '') => console.warn(`[${new Date().toISOString()}] WARN: ${msg}`, data)
};

// Load environment variables
require('dotenv').config({ path: path.join(__dirname, 'agent', '.env') });

// Data file path
const DATA_FILE = path.join(__dirname, 'data', 'submissions.json');

// Ensure data directory exists
if (!fsSync.existsSync(path.join(__dirname, 'data'))) {
    fsSync.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
}

// Rate limiting - simple in-memory store
const rateLimiter = {
    requests: new Map(),
    windowMs: 60000, // 1 minute
    maxRequests: 20,

    check(ip) {
        const now = Date.now();
        const userRequests = this.requests.get(ip) || [];
        const recentRequests = userRequests.filter(time => now - time < this.windowMs);

        if (recentRequests.length >= this.maxRequests) {
            return false;
        }

        recentRequests.push(now);
        this.requests.set(ip, recentRequests);
        return true;
    }
};

// Rate limit middleware
const rateLimit = (req, res, next) => {
    const ip = req.ip || req.connection.remoteAddress;
    if (!rateLimiter.check(ip)) {
        return res.status(429).json({
            success: false,
            error: 'Забагато запитів. Спробуйте пізніше.'
        });
    }
    next();
};

// Multer setup for documents
const upload = multer({
    dest: 'uploads/',
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowedTypes = ['.txt', '.pdf', '.docx', '.png', '.jpg', '.jpeg'];
        const ext = path.extname(file.originalname).toLowerCase();
        if (allowedTypes.includes(ext)) {
            cb(null, true);
        } else {
            cb(new Error('Invalid file type'));
        }
    }
});

// Multer setup for audio files
const audioUpload = multer({
    dest: 'uploads/',
    limits: { fileSize: 25 * 1024 * 1024 }, // 25MB for audio
    fileFilter: (req, file, cb) => {
        const allowedTypes = ['.mp3', '.wav', '.webm', '.ogg', '.m4a', '.flac'];
        const ext = path.extname(file.originalname).toLowerCase();
        if (allowedTypes.includes(ext)) {
            cb(null, true);
        } else {
            cb(new Error('Invalid audio file type'));
        }
    }
});

// Security middleware
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            styleSrc: ["'self'", "'unsafe-inline'"],
            scriptSrc: ["'self'", "'unsafe-inline'"],
            imgSrc: ["'self'", "data:", "blob:"],
        },
    },
    crossOriginEmbedderPolicy: false
}));

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Load submissions from file
async function loadSubmissions() {
    try {
        const data = await fs.readFile(DATA_FILE, 'utf-8');
        return JSON.parse(data);
    } catch (error) {
        return [];
    }
}

// Save submissions to file
async function saveSubmissions(submissions) {
    await fs.writeFile(DATA_FILE, JSON.stringify(submissions, null, 2), 'utf-8');
}

// Initialize Google Cloud Vision client (if credentials available)
let visionClient = null;
try {
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS || process.env.GOOGLE_CLOUD_API_KEY) {
        if (process.env.GOOGLE_CLOUD_API_KEY) {
            // Use API key
            visionClient = new vision.ImageAnnotatorClient({
                apiKey: process.env.GOOGLE_CLOUD_API_KEY
            });
        } else {
            // Use service account credentials
            visionClient = new vision.ImageAnnotatorClient();
        }
        console.log('Google Cloud Vision: Enabled');
    }
} catch (error) {
    console.log('Google Cloud Vision: Disabled (no credentials)');
}

// OCR using Google Cloud Vision API (much better quality than Tesseract)
async function extractTextWithCloudVision(imageBuffer) {
    if (!visionClient) {
        return null;
    }

    try {
        const [result] = await visionClient.textDetection({
            image: { content: imageBuffer.toString('base64') }
        });

        const detections = result.textAnnotations;
        if (detections && detections.length > 0) {
            // First annotation contains all text
            return detections[0].description;
        }
        return '';
    } catch (error) {
        console.error('Cloud Vision error:', error.message);
        return null;
    }
}

// Preprocess image for better OCR quality
async function preprocessImageForOCR(imageBuffer) {
    try {
        const processed = await sharp(imageBuffer)
            .greyscale()
            .normalize()
            .sharpen()
            .toBuffer();
        return processed;
    } catch (error) {
        console.log('Image preprocessing failed, using original:', error.message);
        return imageBuffer;
    }
}

// Extract and process header contact area (for styled resumes with colored headers)
async function extractContactArea(imageBuffer) {
    try {
        const metadata = await sharp(imageBuffer).metadata();
        const headerHeight = Math.floor(metadata.height * 0.30);
        const contactAreaLeft = Math.floor(metadata.width * 0.30);

        // Extract the contact area
        const extracted = await sharp(imageBuffer)
            .extract({
                left: contactAreaLeft,
                top: 0,
                width: metadata.width - contactAreaLeft,
                height: headerHeight
            })
            .toBuffer();

        // Use threshold approach - works best for styled resumes
        const processed = await sharp(extracted)
            .greyscale()
            .threshold(200)
            .toBuffer();

        return processed;
    } catch (error) {
        console.log('Contact area extraction failed:', error.message);
        return null;
    }
}

// OCR for scanned PDFs - uses Cloud Vision if available, falls back to Tesseract
async function extractTextWithOCR(filePath) {
    const useCloudVision = visionClient !== null;
    console.log(`Starting OCR for scanned PDF (${useCloudVision ? 'Cloud Vision' : 'Tesseract'})...`);

    try {
        // Convert PDF to PNG images with higher quality
        const pngPages = await pdfToPng(filePath, {
            disableFontFace: true,
            useSystemFonts: true,
            viewportScale: useCloudVision ? 3.0 : 5.0, // Cloud Vision works well with lower res
            pagesToProcess: [1, 2, 3],
        });

        let fullText = '';

        // Process each page with OCR
        for (let i = 0; i < pngPages.length; i++) {
            console.log(`OCR processing page ${i + 1}/${pngPages.length}...`);

            if (useCloudVision) {
                // Use Google Cloud Vision - much better quality
                const cloudText = await extractTextWithCloudVision(pngPages[i].content);
                if (cloudText) {
                    console.log(`Cloud Vision extracted ${cloudText.length} chars from page ${i + 1}`);
                    fullText += cloudText + '\n';
                }
            } else {
                // Fallback to Tesseract
                const processedNormal = await preprocessImageForOCR(pngPages[i].content);
                const { data: { text: textNormal } } = await Tesseract.recognize(
                    processedNormal,
                    'ukr+eng',
                    {
                        logger: m => {
                            if (m.status === 'recognizing text') {
                                process.stdout.write(`\rOCR page ${i + 1} (full): ${Math.round(m.progress * 100)}%`);
                            }
                        }
                    }
                );
                fullText += textNormal + '\n';

                // For Tesseract, also extract contact area from header
                if (i === 0) {
                    console.log(`\nOCR page ${i + 1} (contact area extraction)...`);
                    const contactArea = await extractContactArea(pngPages[i].content);
                    if (contactArea) {
                        const { data: { text: textContact } } = await Tesseract.recognize(
                            contactArea,
                            'ukr+eng',
                            {
                                logger: m => {
                                    if (m.status === 'recognizing text') {
                                        process.stdout.write(`\rOCR contact area: ${Math.round(m.progress * 100)}%`);
                                    }
                                }
                            }
                        );
                        console.log('\nContact area text:', textContact.substring(0, 300));
                        fullText += '\n--- CONTACT AREA ---\n' + textContact + '\n';
                    }
                }
            }
        }

        console.log(`\nOCR completed. Extracted ${fullText.length} chars`);
        return fullText;
    } catch (error) {
        console.error('OCR error:', error.message);
        throw new Error('Помилка OCR: ' + error.message);
    }
}

// OCR for image files (PNG, JPG)
async function extractTextFromImage(filePath) {
    const useCloudVision = visionClient !== null;
    console.log(`Starting OCR for image file (${useCloudVision ? 'Cloud Vision' : 'Tesseract'})...`);

    try {
        const imageBuffer = await fs.readFile(filePath);

        if (useCloudVision) {
            // Use Google Cloud Vision
            const cloudText = await extractTextWithCloudVision(imageBuffer);
            if (cloudText) {
                console.log(`Cloud Vision extracted ${cloudText.length} chars`);
                return cloudText;
            }
        }

        // Fallback to Tesseract
        const processedImage = await preprocessImageForOCR(imageBuffer);
        const { data: { text } } = await Tesseract.recognize(
            processedImage,
            'ukr+eng',
            {
                logger: m => {
                    if (m.status === 'recognizing text') {
                        process.stdout.write(`\rOCR: ${Math.round(m.progress * 100)}%`);
                    }
                }
            }
        );

        console.log(`\nOCR completed. Extracted ${text.length} chars`);
        return text;
    } catch (error) {
        console.error('Image OCR error:', error.message);
        throw new Error('Помилка OCR зображення: ' + error.message);
    }
}

// Extract text from files (async)
async function extractText(filePath, originalName) {
    const ext = path.extname(originalName).toLowerCase();

    if (ext === '.txt') {
        return await fs.readFile(filePath, 'utf-8');
    }

    if (ext === '.png' || ext === '.jpg' || ext === '.jpeg') {
        return await extractTextFromImage(filePath);
    }

    if (ext === '.pdf') {
        const dataBuffer = await fs.readFile(filePath);
        const data = await pdfParse(dataBuffer);

        // If regular parsing got very little text, try OCR
        if (data.text.trim().length < 50) {
            console.log('PDF has little text, trying OCR...');
            return await extractTextWithOCR(filePath);
        }

        return data.text;
    }

    if (ext === '.docx') {
        const result = await mammoth.extractRawText({ path: filePath });
        return result.value;
    }

    throw new Error('Unsupported file type');
}

// Transcribe audio with AssemblyAI
async function transcribeAudio(filePath, originalName) {
    console.log('Starting audio transcription with AssemblyAI...');

    const apiKey = process.env.ASSEMBLYAI_API_KEY;

    if (!apiKey || apiKey === 'your_assemblyai_api_key_here') {
        throw new Error('ASSEMBLYAI_API_KEY не налаштовано. Отримайте ключ на https://www.assemblyai.com/dashboard');
    }

    const client = new AssemblyAI({ apiKey });

    try {
        // Get absolute path for the file
        const absolutePath = path.resolve(filePath);

        console.log(`Uploading and transcribing: ${originalName}`);

        const transcript = await client.transcripts.transcribe({
            audio: absolutePath,
            language_detection: true, // Auto-detect language (supports English, Ukrainian, etc.)
            punctuate: true,
            format_text: true,
        });

        if (transcript.status === 'error') {
            throw new Error(transcript.error || 'Помилка транскрипції');
        }

        console.log(`Transcription completed. Length: ${transcript.text?.length || 0} chars`);
        return transcript.text || '';
    } catch (error) {
        console.error('AssemblyAI error:', error.message);
        throw new Error('Помилка транскрипції: ' + error.message);
    }
}

// Retry wrapper for API calls
async function withRetry(fn, maxRetries = 3, delay = 1000) {
    for (let i = 0; i < maxRetries; i++) {
        try {
            return await fn();
        } catch (error) {
            if (i === maxRetries - 1) throw error;
            await new Promise(r => setTimeout(r, delay * (i + 1)));
        }
    }
}

// Fix common OCR errors in text
function fixOCRErrors(text) {
    if (!text) return text;

    let fixed = text
        // Fix common email OCR errors
        .replace(/grmad\s*com/gi, 'gmail.com')
        .replace(/gmal\s*\.\s*com/gi, 'gmail.com')
        .replace(/gmall\.com/gi, 'gmail.com')
        .replace(/gmai1\.com/gi, 'gmail.com')
        .replace(/qmail\.com/gi, 'gmail.com')
        .replace(/@gmai\s+com/gi, '@gmail.com')
        .replace(/hotmai1\.com/gi, 'hotmail.com')
        .replace(/yah00\.com/gi, 'yahoo.com')
        // Fix phone OCR errors - common character confusions
        .replace(/\+ABD/gi, '+380')
        .replace(/BET/gi, '687')
        .replace(/\+З80/g, '+380')
        .replace(/\+з80/g, '+380')
        // Fix date OCR errors
        .replace(/chem\s+(\d{4})/gi, 'січня $1')
        .replace(/(\s|^)з\s+(січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня)/gi, ' 2 $2')
        .replace(/(\s|^)З\s+(січня|лютого|березня|квітня|травня|червня|липня|серпня|вересня|жовтня|листопада|грудня)/gi, ' 2 $2')
        ;

    return fixed;
}

// Fix truncated Ukrainian city names from OCR
function fixTruncatedCity(city) {
    if (!city) return city;

    const cityMappings = {
        'хмельниць': 'Хмельницький',
        'хмельницьк': 'Хмельницький',
        "кам'янсь": "Кам'янське",
        "кам'янськ": "Кам'янське",
        'дніпр': 'Дніпро',
        'запорі': 'Запоріжжя',
        'запоріж': 'Запоріжжя',
        'запоріжж': 'Запоріжжя',
        'льві': 'Львів',
        'одес': 'Одеса',
        'харк': 'Харків',
        'харків': 'Харків',
        'вінниц': 'Вінниця',
        'вінниця': 'Вінниця',
        'полтав': 'Полтава',
        'черкас': 'Черкаси',
        'житоми': 'Житомир',
        'черніг': 'Чернігів',
        'чернів': 'Чернівці',
        'рівн': 'Рівне',
        'луць': 'Луцьк',
        'суми': 'Суми',
        'терноп': 'Тернопіль',
        'івано-франкі': 'Івано-Франківськ',
        'ужгор': 'Ужгород',
        'миколаї': 'Миколаїв',
        'херсон': 'Херсон',
        'кропивниць': 'Кропивницький',
    };

    const lowerCity = city.toLowerCase().trim();

    for (const [truncated, full] of Object.entries(cityMappings)) {
        if (lowerCity === truncated || lowerCity.startsWith(truncated)) {
            return full;
        }
    }

    return city;
}

// Detect fake/placeholder data patterns
function isFakeEmail(email) {
    if (!email) return false;
    const fakePatterns = [
        /example\./i,
        /test@/i,
        /@example\./i,
        /@test\./i,
        /sample@/i,
        /placeholder/i,
        /your.*email/i,
        /email@/i,
        /user@/i,
        /name@/i,
        /fake/i,
        /dummy/i,
        /xxx/i,
        /abc@/i,
        /123@/i,
    ];
    return fakePatterns.some(pattern => pattern.test(email));
}

// Validate Ukrainian phone number format
function isValidUkrainianPhone(phone) {
    if (!phone) return false;
    const cleaned = phone.replace(/[\s\-\(\)]/g, '');
    // Valid formats: +380XXXXXXXXX or 0XXXXXXXXX (10 digits after 0)
    const validPattern = /^(\+380|380|0)\d{9}$/;
    return validPattern.test(cleaned);
}

function isFakePhone(phone) {
    if (!phone) return false;
    const cleaned = phone.replace(/[\s\-\(\)]/g, '');
    const fakePatterns = [
        /^(\+?380)?0{7,}/,  // All zeros
        /123456/,           // Sequential
        /(\d)\1{5,}/,       // Same digit repeated 6+ times
        /^(\+?380)?67123/,  // Example pattern
        /^(\+?380)?00000/,
        /1234567890/,       // Common test number
        /0987654321/,       // Reverse sequence
    ];
    return fakePatterns.some(pattern => pattern.test(cleaned));
}

// Normalize phone to +380 format
function normalizePhone(phone) {
    if (!phone) return '';
    let cleaned = phone.replace(/[\s\-\(\)]/g, '');
    // Convert 0XX to +380XX
    if (cleaned.startsWith('0') && cleaned.length === 10) {
        cleaned = '+380' + cleaned.substring(1);
    }
    // Add + if starts with 380
    if (cleaned.startsWith('380') && !cleaned.startsWith('+')) {
        cleaned = '+' + cleaned;
    }
    return cleaned;
}

// Validate and extract phone from text
function extractValidPhone(phone, originalText) {
    if (!phone) return '';
    if (isFakePhone(phone)) {
        logger.warn(`Detected fake phone: ${phone}, clearing...`);
        return '';
    }
    const normalized = normalizePhone(phone);
    if (!isValidUkrainianPhone(normalized)) {
        logger.warn(`Invalid phone format: ${phone}, clearing...`);
        return '';
    }
    return normalized;
}

// Validate and extract email from text
function extractValidEmail(email, originalText) {
    if (!email) return '';
    if (isFakeEmail(email)) {
        logger.warn(`Detected fake email: ${email}, clearing...`);
        return '';
    }
    // Basic email format validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
        logger.warn(`Invalid email format: ${email}, clearing...`);
        return '';
    }
    // Verify email exists in original text (case-insensitive)
    if (originalText && !originalText.toLowerCase().includes(email.toLowerCase().split('@')[0])) {
        logger.warn(`Email ${email} not found in original text, clearing...`);
        return '';
    }
    return email.toLowerCase();
}

// Validate LLM response
function validateLLMResponse(data, originalText = '') {
    const requiredFields = ['position', 'city', 'skills', 'hasExperience', 'isStudent'];
    const validated = {};

    for (const field of requiredFields) {
        if (data[field] !== undefined) {
            validated[field] = data[field];
        } else {
            validated[field] = field.includes('has') || field.includes('is') ? false : '';
        }
    }

    // Fix truncated city names from OCR
    validated.city = fixTruncatedCity(validated.city);

    // Optional fields with defaults
    validated.salary = data.salary || '';
    validated.companies = Array.isArray(data.companies) ? data.companies.join(', ') : (data.companies || '');
    validated.workPeriod = data.workPeriod || '';

    // Age validation - must be reasonable (16-99)
    let age = typeof data.age === 'number' ? data.age : (parseInt(data.age) || null);
    if (age !== null && (age < 16 || age > 99)) {
        console.log(`Invalid age ${age}, setting to null`);
        age = null;
    }
    validated.age = age;

    // Phone and email validation with fake detection
    validated.phone = extractValidPhone(data.phone, originalText);
    validated.email = extractValidEmail(data.email, originalText);

    return validated;
}

// Parse resume with LLM
async function parseResumeWithLLM(resumeText) {
    const apiKey = process.env.OPENROUTER_API_KEY;

    if (!apiKey || apiKey === 'your_api_key_here') {
        throw new Error('API ключ не налаштовано');
    }

    // Fix common OCR errors before sending to LLM
    const cleanedText = fixOCRErrors(resumeText);

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;
    const currentDate = now.toLocaleDateString('uk-UA');

    const prompt = `Проаналізуй це резюме та витягни ТІЛЬКИ ту інформацію, яка ЯВНО присутня в тексті.

КРИТИЧНО ВАЖЛИВО:
- НІКОЛИ не вигадуй дані яких немає в тексті!
- Якщо email/телефон НЕ ЗНАЙДЕНО в тексті → повертай ПУСТИЙ РЯДОК ""
- НЕ генеруй приклади типу "example@email.com" або "+380 67 123 45 67"
- Краще залишити поле пустим, ніж вигадати дані!

ВАЖЛИВО: ВСІ ВІДПОВІДІ МАЮТЬ БУТИ УКРАЇНСЬКОЮ МОВОЮ!
- Посада: українською (наприклад "Продавець-консультант", НЕ "Sales Consultant")
- Навички: українською (наприклад "Продажі, Комунікація", НЕ "Sales, Communication")
- Компанії: українською
- Усі текстові поля: ТІЛЬКИ УКРАЇНСЬКОЮ

ПОТОЧНА ДАТА: ${currentDate} (рік: ${currentYear}, місяць: ${currentMonth})

ВІК (age):
- ВАЖЛИВО: Уважно шукай рік народження в тексті!
- Шукай дату народження у форматах:
  * "31.01.1995" або "1995.01.31" → рік 1995
  * "1995 р.н." або "р.н. 1995" → рік 1995
  * "народився 1995" або "дата народження: 1995" → рік 1995
  * "01 січня 1995" → рік 1995
  * Просто рік "1993" біля слова "народження" або "р.н."
- ОБЧИСЛЕННЯ: Якщо знайдено рік народження (наприклад 2001):
  * вік = ${currentYear} - 2001 = ${currentYear - 2001} років
  * Приклад: 1993 → ${currentYear} - 1993 = ${currentYear - 1993}
  * Приклад: 2001 → ${currentYear} - 2001 = ${currentYear - 2001}
- Якщо вказано явно "25 років" або "вік: 25" → використай це число
- Якщо НЕ знайдено жодної інформації про вік → age: null
- ЗАВЖДИ повертай тільки число (наприклад 23, 31) або null

ВАЖЛИВО - ОБЧИСЛЕННЯ ДОСВІДУ:
- Підсумуй ВСІ періоди роботи з резюме
- Якщо вказано "2020-2023" → це 3 роки
- Якщо вказано "січень 2020 - теперішній час" → порахуй до ${currentYear}
- Якщо є кілька місць роботи, ДОДАЙ всі періоди разом
- Формат відповіді: "X років Y місяців" або "X років"

ВАЖЛИВО: Текст може містити обрізані слова з OCR.
Якщо бачиш обрізані назви міст, доповни їх:
- "Хмельниць" → "Хмельницький"
- "Кам'янсь" → "Кам'янське"
- "Дніпр" → "Дніпро"
- "Запорі" → "Запоріжжя"
- "Льв" → "Львів"
- "Київ" → "Київ"
- "Одес" → "Одеса"
- "Харк" → "Харків"

ТЕЛЕФОН (phone):
- Шукай в тексті номер що містить 10+ цифр
- Якщо знайдено номер з 0 на початку → заміни 0 на +380
- Якщо номер НЕ знайдено → phone: ""
- ЗАБОРОНЕНО вигадувати номери!

EMAIL (email):
- Шукай в тексті патерн із символом @
- Якщо знайдено email → копіюй точно
- Якщо email НЕ знайдено → email: ""
- ЗАБОРОНЕНО вигадувати email типу example@, test@, тощо!

Обов'язкові поля:
- position: Посада (УКРАЇНСЬКОЮ!)
- city: Місто проживання
- phone: Номер телефону (формат: +380XXXXXXXXX, з пробілами якщо є)
- email: Email адреса (точно як в резюме, малими літерами)
- salary: Зарплатні очікування (формат: "20000 - 25000 грн" або "1500 USD")
- skills: Ключові навички через кому (УКРАЇНСЬКОЮ!)
- hasExperience: boolean (true якщо є будь-який досвід роботи)
- companies: Компанії де працював (формат: "Компанія (період)")
- workPeriod: ЗАГАЛЬНИЙ стаж (сума всіх періодів роботи, наприклад "5 років 3 місяці")
- isStudent: boolean (true якщо зараз студент або вчиться)
- age: число (ОБЧИСЛЕНИЙ вік на основі дати народження, тільки число!)

Резюме:
${cleanedText.substring(0, 4000)}

Відповідай ТІЛЬКИ валідним JSON, без додаткового тексту.`;

    const makeRequest = async () => {
        const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'HTTP-Referer': 'http://localhost:3000',
                'X-Title': 'Resume Parser'
            },
            body: JSON.stringify({
                model: 'anthropic/claude-3.5-sonnet',
                messages: [{ role: 'user', content: prompt }],
                temperature: 0.1,
                max_tokens: 1000
            })
        });

        if (!response.ok) {
            throw new Error(`API error: ${response.status}`);
        }

        return response.json();
    };

    const result = await withRetry(makeRequest);
    let content = result.choices[0].message.content.trim();

    // Clean markdown
    content = content.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();

    const parsed = JSON.parse(content);
    return validateLLMResponse(parsed, cleanedText);
}

// API: Parse resume
app.post('/api/parse-resume', rateLimit, upload.single('resume'), async (req, res) => {
    if (!req.file) {
        logger.warn('Parse resume: No file uploaded');
        return res.status(400).json({ success: false, error: 'Файл не завантажено' });
    }

    const filePath = req.file.path;

    try {
        logger.info(`Processing resume: ${req.file.originalname}`);
        const resumeText = await extractText(filePath, req.file.originalname);
        logger.info(`Extracted ${resumeText.length} chars from ${req.file.originalname}`);

        // Check if we got enough text after OCR
        if (resumeText.trim().length < 30) {
            logger.warn(`Insufficient text extracted from ${req.file.originalname}`);
            return res.json({
                success: false,
                error: 'Не вдалося витягти текст навіть з OCR. Перевірте якість файлу.'
            });
        }

        const parsedData = await parseResumeWithLLM(resumeText);
        logger.info(`Parsed resume: ${parsedData.position || 'Unknown'} from ${parsedData.city || 'Unknown'}`);

        res.json({ success: true, data: parsedData });

    } catch (error) {
        logger.error(`Resume parse error: ${req.file.originalname}`, error.message);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        fs.unlink(filePath).catch(() => {});
    }
});

// API: Parse voice resume
app.post('/api/parse-voice', rateLimit, audioUpload.single('audio'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ success: false, error: 'Аудіо файл не завантажено' });
    }

    const filePath = req.file.path;

    try {
        console.log(`\nProcessing voice: ${req.file.originalname}`);

        // Transcribe audio to text
        const transcribedText = await transcribeAudio(filePath, req.file.originalname);
        console.log(`Transcribed: ${transcribedText.substring(0, 200)}...`);

        if (transcribedText.trim().length < 20) {
            return res.json({
                success: false,
                error: 'Не вдалося розпізнати мову. Перевірте якість аудіо.'
            });
        }

        // Parse transcribed text with LLM
        const parsedData = await parseResumeWithLLM(transcribedText);
        console.log('Parsed voice resume:', JSON.stringify(parsedData, null, 2));

        res.json({ success: true, data: parsedData, transcription: transcribedText });

    } catch (error) {
        console.error('Voice processing error:', error.message);
        res.status(500).json({ success: false, error: error.message });
    } finally {
        fs.unlink(filePath).catch(() => {});
    }
});

// API: Submit form
app.post('/api/submit', rateLimit, async (req, res) => {
    try {
        const submissions = await loadSubmissions();

        const data = {
            id: Date.now(),
            timestamp: new Date().toISOString(),
            position: String(req.body.position || '').substring(0, 200),
            city: String(req.body.city || '').substring(0, 100),
            phone: String(req.body.phone || '').substring(0, 20),
            email: String(req.body.email || '').substring(0, 100),
            salary: String(req.body.salary || '').substring(0, 100),
            skills: String(req.body.skills || '').substring(0, 1000),
            hasExperience: Boolean(req.body.hasExperience),
            companies: String(req.body.companies || '').substring(0, 500),
            workPeriod: String(req.body.workPeriod || '').substring(0, 50),
            isStudent: Boolean(req.body.isStudent),
            age: parseInt(req.body.age) || null,
            source: String(req.body.source || '').substring(0, 50),
            status: String(req.body.status || 'new').substring(0, 20),
            notes: String(req.body.notes || '').substring(0, 1000)
        };

        submissions.push(data);
        await saveSubmissions(submissions);

        logger.info(`New submission: ${data.position} from ${data.city} (ID: ${data.id})`);

        res.json({ success: true, id: data.id });

    } catch (error) {
        res.status(500).json({ success: false, error: 'Помилка збереження' });
    }
});

// API: Update submission
app.put('/api/submissions/:id', rateLimit, async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        let submissions = await loadSubmissions();
        const index = submissions.findIndex(s => s.id === id);

        if (index === -1) {
            return res.status(404).json({ success: false, error: 'Не знайдено' });
        }

        // Update fields while preserving id and timestamp
        submissions[index] = {
            ...submissions[index],
            position: String(req.body.position || '').substring(0, 200),
            city: String(req.body.city || '').substring(0, 100),
            phone: String(req.body.phone || '').substring(0, 20),
            email: String(req.body.email || '').substring(0, 100),
            salary: String(req.body.salary || '').substring(0, 100),
            skills: String(req.body.skills || '').substring(0, 1000),
            hasExperience: Boolean(req.body.hasExperience),
            companies: String(req.body.companies || '').substring(0, 500),
            workPeriod: String(req.body.workPeriod || '').substring(0, 50),
            isStudent: Boolean(req.body.isStudent),
            age: parseInt(req.body.age) || null,
            source: String(req.body.source || '').substring(0, 50),
            status: String(req.body.status || 'new').substring(0, 20),
            notes: String(req.body.notes || '').substring(0, 1000)
        };

        await saveSubmissions(submissions);
        console.log('\n=== Updated Submission ===');
        console.log(JSON.stringify(submissions[index], null, 2));

        res.json({ success: true, data: submissions[index] });

    } catch (error) {
        res.status(500).json({ success: false, error: 'Помилка оновлення' });
    }
});

// API: Get submissions with pagination
app.get('/api/submissions', async (req, res) => {
    try {
        const submissions = await loadSubmissions();
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 50;
        const all = req.query.all === 'true';

        // If all=true, return all submissions (for backward compatibility)
        if (all) {
            logger.info(`Fetched all ${submissions.length} submissions`);
            return res.json(submissions);
        }

        // Pagination
        const startIndex = (page - 1) * limit;
        const endIndex = page * limit;
        const paginatedSubmissions = submissions
            .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
            .slice(startIndex, endIndex);

        logger.info(`Fetched submissions page ${page}, limit ${limit}, total ${submissions.length}`);

        res.json({
            data: paginatedSubmissions,
            pagination: {
                page,
                limit,
                total: submissions.length,
                totalPages: Math.ceil(submissions.length / limit),
                hasMore: endIndex < submissions.length
            }
        });
    } catch (error) {
        logger.error('Failed to fetch submissions', error.message);
        res.status(500).json({ success: false, error: 'Помилка завантаження' });
    }
});

// API: Delete submission
app.delete('/api/submissions/:id', async (req, res) => {
    try {
        const id = parseInt(req.params.id);
        let submissions = await loadSubmissions();
        const initialLength = submissions.length;

        submissions = submissions.filter(s => s.id !== id);

        if (submissions.length === initialLength) {
            return res.status(404).json({ success: false, error: 'Не знайдено' });
        }

        await saveSubmissions(submissions);
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, error: 'Помилка видалення' });
    }
});

// API: Clear all
app.delete('/api/submissions', async (req, res) => {
    await saveSubmissions([]);
    res.json({ success: true });
});

// Start server
app.listen(PORT, () => {
    logger.info(`Server started on http://localhost:${PORT}`);
    logger.info(`Security: helmet.js enabled`);
    logger.info(`OpenRouter API: ${process.env.OPENROUTER_API_KEY ? 'Enabled' : 'Disabled'}`);
    logger.info(`AssemblyAI API: ${process.env.ASSEMBLYAI_API_KEY && process.env.ASSEMBLYAI_API_KEY !== 'your_assemblyai_api_key_here' ? 'Enabled' : 'Disabled (voice)'}`);
    logger.info(`Google Cloud Vision: ${visionClient ? 'Enabled (better OCR)' : 'Disabled (using Tesseract)'}`);
});
