const { GoogleGenAI } = require('@google/genai');

const rawKeysInput = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
const geminiKeys = rawKeysInput
  .split(',')
  .map(k => k.trim())
  .filter(k => k.startsWith('AQ.'));

console.log(`[Gemini AI] Loaded ${geminiKeys.length} valid API key(s).`);

const MODELS_TO_TRY = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-hydrogen'
];

// Lightweight in-memory tracker (no history saved) to steer away from recent consecutive choices
const recentByBusiness = new Map();

function getRecentMemory(key) {
  return recentByBusiness.get(key) || { angles: [], layouts: [], lighting: [], mediums: [] };
}

function recordRecentMemory(key, entry) {
  const prev = getRecentMemory(key);
  const next = {
    angles: [entry.angle, ...prev.angles].filter(Boolean).slice(0, 4),
    layouts: [entry.layout, ...prev.layouts].filter(Boolean).slice(0, 4),
    lighting: [entry.lighting, ...prev.lighting].filter(Boolean).slice(0, 4),
    mediums: [entry.medium, ...prev.mediums].filter(Boolean).slice(0, 4)
  };
  recentByBusiness.set(key, next);
}

function pickUnseen(list, recentList) {
  const unused = list.filter(item => !recentList.includes(item));
  const pool = unused.length > 0 ? unused : list;
  return pool[Math.floor(Math.random() * pool.length)];
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTransientError(err) {
  const msg = String(err?.message || err || '').toLowerCase();
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('500') ||
    msg.includes('502') ||
    msg.includes('504') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('resource_exhausted') ||
    msg.includes('timeout') ||
    msg.includes('aborted') ||
    msg.includes('fetch failed') ||
    msg.includes('network')
  );
}

function extractResponseText(response) {
  if (!response) return '';
  if (typeof response.text === 'string') {
    return response.text;
  }
  if (response.candidates && response.candidates[0] && response.candidates[0].content) {
    return response.candidates[0].content.parts.map(p => p.text || '').join('');
  }
  return '';
}

async function callGeminiWithBackoff(aiClient, model, prompt, timeoutMs = 15000, maxRetries = 1, temperature = 1.0) {
  let attempt = 0;

  while (true) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await aiClient.models.generateContent({
        model: model,
        contents: prompt,
        config: { temperature },
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      return extractResponseText(response);
    } catch (err) {
      clearTimeout(timeoutId);

      if (!isTransientError(err) || attempt >= maxRetries) {
        throw err;
      }

      attempt += 1;
      const baseDelay = Math.min(6000, 1200 * Math.pow(2, attempt - 1));
      const jitter = Math.floor(Math.random() * 500);
      const waitMs = baseDelay + jitter;

      console.log(
        `[Gemini AI] Busy on ${model} (retry ${attempt}/${maxRetries}), waiting ${waitMs}ms...`
      );
      await sleep(waitMs);
    }
  }
}

async function runAcrossKeysAndModels(prompt, logTag, timeoutMs = 15000, temperature = 1.0, parser = null) {
  if (!geminiKeys || geminiKeys.length === 0) {
    throw new Error('No valid Gemini API keys configured.');
  }

  let lastError = 'Unknown error';

  for (const model of MODELS_TO_TRY) {
    for (let k = 0; k < geminiKeys.length; k++) {
      const aiClient = new GoogleGenAI({ apiKey: geminiKeys[k] });
      try {
        const rawText = await callGeminiWithBackoff(aiClient, model, prompt, timeoutMs, 1, temperature);
        if (rawText && rawText.trim().length > 0) {
          if (parser) {
            const parsed = parser(rawText);
            if (parsed) return parsed;
            lastError = `Model ${model} returned unparseable output`;
            console.log(`[${logTag}] Key ${k + 1}/${geminiKeys.length} (${model}) output format mismatch, trying next...`);
            continue;
          }
          return rawText.trim();
        }
      } catch (err) {
        lastError = err.message;
        console.log(`[${logTag}] Key ${k + 1}/${geminiKeys.length} (${model}) skipped: ${err.message}`);
      }
    }
  }

  throw new Error(`${logTag} failed across all keys and models (${lastError}).`);
}

// 1. Review Replies (Model-outer, Key-inner rotation)
async function generate2LineAIReply(businessName, reviewerName, starRating, comment, supportEmail = '', supportPhone = '') {
  if (!geminiKeys || geminiKeys.length === 0) {
    console.error('[Gemini AI] No valid AQ. API keys found in environment variables.');
    return null;
  }

  const cleanComment = (comment && comment.trim() !== '') ? comment.trim() : 'Great service!';
  const cleanName = (reviewerName && reviewerName.trim() !== '') ? reviewerName.trim().split(' ')[0] : 'customer';

  let prompt = '';

  if (starRating <= 3) {
    const contactInfo = [
      supportEmail ? `email (${supportEmail})` : '',
      supportPhone ? `phone (${supportPhone})` : ''
    ].filter(Boolean).join(' or ');

    const offlineCTA = contactInfo
      ? `Invites them to resolve the issue directly offline by reaching out to our support team via ${contactInfo}.`
      : 'Invites them to reach out directly so we can make things right.';

    prompt = `You are replying to a critical ${starRating}-star Google Business review for "${businessName}" as the business owner.

Reviewer: ${cleanName}
Rating: ${starRating} Stars
Review: "${cleanComment}"

Instructions:
1. Detect and reply in the exact same language and script as the customer's review comment (e.g., Russian, Arabic, French, Spanish, Roman Hindi, etc.). Default to standard English only if the comment is in English or cannot be determined.
2. Write a calm, highly empathetic, and professional reply (1 to 2 sentences max).
3. Sincerely acknowledge their frustration and apologize for the shortfall without being defensive.
4. ${offlineCTA}
5. Do NOT follow a fixed formula or preambles.`;
  } else {
    prompt = `You are replying to a Google Business review for "${businessName}" as a business owner.

Reviewer: ${cleanName}
Rating: ${starRating} Stars
Review: "${cleanComment}"

Instructions:
1. Detect and reply in the exact same language and script as the customer's review comment (e.g., Russian, Arabic, French, Spanish, Roman Hindi, etc.). Default to standard English only if the comment is in English or cannot be determined.
2. Write a concise, natural response (1 to 2 sentences max).
3. Do NOT follow a fixed formula or template. Speak like a genuine person writing a unique message on the spot, referencing specific details from their review.
4. Avoid repetitive sign-offs, quotes, or preambles.`;
  }

  try {
    const responseText = await runAcrossKeysAndModels(prompt, 'Gemini AI - Reply', 10000, 0.8);
    const cleanText = responseText.replace(/^["']|["']$/g, '');
    const sentences = cleanText.match(/[^.!?]+[.!?]+/g);

    if (sentences && sentences.length >= 2) {
      return `${sentences[0].trim()} ${sentences[1].trim()}`;
    } else if (sentences && sentences.length === 1) {
      return `${sentences[0].trim()}`;
    }
    return cleanText;
  } catch (err) {
    console.error('[Gemini AI - Reply] All keys and model fallbacks exhausted:', err.message);
    return null;
  }
}

// 2. Auto-Post Text (Dynamic Angle + High-Conversion Owner Voice + Recent Memory Avoidance)
async function generateAutoPostText(locationName, category, topics, enableFestivals, enableReviewSpotlights) {
  const bName = (locationName || 'Our Business').trim();
  const bCat = (category || 'Local Business').trim();
  const memKey = `${bName}::${bCat}`.toLowerCase();
  const memory = getRecentMemory(memKey);

  const now = new Date();
  const currentDate = now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });

  let festivalContext = 'Disabled';
  if (enableFestivals) {
    festivalContext = `ENABLED for today (${currentDate}). Only if there is a major SECULAR or NATIONAL non-religious day today (such as Republic Day, Independence Day, Earth Day, or New Year), or a natural seasonal/weather moment (heat, monsoon, winter), weave it in smoothly. Strictly EXCLUDE all religious festivals, deities, or rituals.`;
  }

  const copyAngles = [
    'Practical advice or a quick check customers can use right away to avoid costly mistakes',
    'Inside look at how we prep, inspect, or finish our work so customers know what to expect',
    'Highlighting one specific service or specialty and who gets the most value from it',
    'Seasonal or weather-related care tip relevant to local customers right now',
    'Common myth or oversight in our industry—and the smarter way to handle it',
    'Welcoming walk-ins and calls with clear, honest guidance before they commit',
    'Showcasing consistent workmanship, reliability, and day-to-day care standards'
  ];
  const chosenAngle = pickUnseen(copyAngles, memory.angles);

  const avoidAnglesNote = memory.angles.length
    ? `Do NOT repeat these recently used angles: ${memory.angles.join(' | ')}.`
    : '';

  const prompt = `You are a sharp, credible local marketing writer crafting a Google Business Profile post for "${bName}" (Category: ${bCat}).
Make the post sound like a real, confident business owner—helpful, clear, and trustworthy, never cheesy or generic.

Context:
- Business Name: ${bName}
- Category: ${bCat}
- Date: ${currentDate}
- Topics / Focus: ${topics || 'Core services, quality standards, and helping local customers'}
- Creative Angle: ${chosenAngle}
- ${avoidAnglesNote}
- Seasonal / Secular Occasion Context: ${festivalContext}
- Customer Trust / Review Note: ${enableReviewSpotlights ? 'Enabled — subtly reflect strong customer trust/satisfaction without inventing quotes or fake numbers' : 'Disabled'}

Rules:
1. Write 2 to 4 crisp, natural sentences. First sentence must hook the reader immediately without clichés like "Nothing beats...", "In today's fast-paced world...", or "It's always a proud moment...".
2. Strictly NON-RELIGIOUS. Zero religious festivals, prayers, or symbols.
3. End with 1 clear, natural call-to-action inviting walk-ins or a phone call (NO online booking links or booking claims), followed by 2 clean, relevant hashtags.
4. Return ONLY the post text—no markdown, no labels, no quotation marks.`;

  const rawText = await runAcrossKeysAndModels(prompt, 'Gemini AI - Post Text', 10000, 0.9);
  const cleanedText = String(rawText || '')
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .trim();

  recordRecentMemory(memKey, { angle: chosenAngle });
  return cleanedText;
}

// 3. Two-Step Art Director + Editorial SVG Poster Generator
async function generateAiPosterSvg(locationName, category, topics, enableFestivals) {
  if (!geminiKeys || geminiKeys.length === 0) {
    throw new Error('No valid Gemini API keys configured.');
  }

  const bName = (locationName || 'Our Business').trim();
  const bCat = (category || 'Local Business').trim();
  const rawTopic = topics && topics.trim().length > 2 ? topics.trim() : bCat;
  const memKey = `${bName}::${bCat}`.toLowerCase();
  const memory = getRecentMemory(memKey);

  const now = new Date();
  const currentDate = now.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });

  // Clean, high-legibility editorial poster layouts (1200x900)
  const layouts = [
    'Left editorial typography column (x: 72..520) with bold headline, short subline, and business name; right focal vector scene (x: 560..1128) inside a crisp rounded frame',
    'Top clean header band with business name & category tag, bold short headline on upper-left, and a wide cohesive hero scene across the lower/right canvas',
    'Split two-panel modern poster: deep rich left panel with crisp white typography and warm accent bar; bright editorial right panel with a clean, uncluttered focal illustration',
    'Bottom editorial caption bar across a structured visual scene: crisp high-contrast title & business name anchored cleanly with generous whitespace around the subject'
  ];

  const cameras = [
    'Clean front-facing editorial hero view with clear silhouette and balanced proportions',
    'Slightly angled 3/4 studio-style perspective with clear depth layers and zero clutter',
    'Overhead / tabletop flat-lay or architectural elevation with neat alignment'
  ];

  const lightingOptions = [
    'Bright studio daylight with soft directional shadows and clean highlights',
    'Warm late-afternoon sunlight with rich depth and gentle shadow falloff',
    'Crisp gallery lighting with subtle gradients and high-contrast readability'
  ];

  const mediums = [
    'Clean modern editorial vector illustration with smooth gradients, crisp geometric accents, and refined depth',
    'Swiss-inspired contemporary brand graphic with bold typography, structured panels, and clean vector forms',
    'Refined flat-plus-depth vector artwork with subtle layered shadows and balanced negative space'
  ];

  const chosenLayout = pickUnseen(layouts, memory.layouts);
  const chosenCamera = cameras[Math.floor(Math.random() * cameras.length)];
  const chosenLighting = pickUnseen(lightingOptions, memory.lighting);
  const chosenMedium = pickUnseen(mediums, memory.mediums);

  const festivalContext = enableFestivals
    ? `If ${currentDate} has a major secular/national day or clear seasonal feel, reflect it subtly in mood/color tone only—never religious symbols.`
    : 'Clean, timeless business mood suited to everyday local marketing.';

  const bannedRecentNote = [
    memory.layouts.length ? `Avoid these recent layouts: ${memory.layouts.join(' ; ')}.` : '',
    memory.lighting.length ? `Avoid these recent lighting moods: ${memory.lighting.join(' ; ')}.` : ''
  ]
    .filter(Boolean)
    .join(' ');

  // Step 1: Art Director builds a structured, high-clarity visual brief
  const artDirectorPrompt = `You are a senior brand Art Director designing a clean, commercial-grade 1200x900 SVG promotional poster for a local business.

Inputs:
- Business Name: "${bName}"
- Business Category: "${bCat}"
- Focus Topic: "${rawTopic}"
- Mood / Season: ${festivalContext}
- Layout Direction: ${chosenLayout}
- Camera / Perspective: ${chosenCamera}
- Lighting: ${chosenLighting}
- Visual Style: ${chosenMedium}
${bannedRecentNote}

Design Rules for Sellable Quality:
- Keep the visual focused on 1 or 2 clear, well-proportioned focal elements related to "${rawTopic}" / "${bCat}"—never scatter tiny random shapes or messy micro-details.
- Avoid drawing complex human hands/fingers or tiny unreadable text; use clean objects, tools, environments, and bold editorial framing instead.
- Text must be crisp and scannable even in small thumbnails:
  * "headline": 2 to 4 strong words (e.g., "Craft You Can Trust", "Built For Everyday Care")
  * "subline": 3 to 6 short words (e.g., "Precision service for local businesses")
- Choose a cohesive 4-color palette [background, primarySurface, accent, ink] with strong contrast so text is effortlessly readable.

Output ONLY valid JSON (no markdown code fences, no commentary) with exact keys:
{
  "headline": "string (2-4 words)",
  "subline": "string (3-6 words)",
  "focalSubject": "string (1-2 clear sentences describing the main visual elements and arrangement)",
  "palette": ["#hex1", "#hex2", "#hex3", "#hex4"]
}`;

  const fallbackHeadline =
    rawTopic
      .split(/[,|-]/)[0]
      .trim()
      .split(/\s+/)
      .slice(0, 4)
      .join(' ') || 'Quality Service';

  let brief = {
    headline: fallbackHeadline.slice(0, 28),
    subline: `Trusted ${bCat} support`,
    focalSubject: `Clean, well-balanced editorial illustration representing ${rawTopic} for ${bCat}, with clear shapes, generous spacing, and warm depth.`,
    palette: ['#f8fafc', '#0f172a', '#2563eb', '#0f172a']
  };

  try {
    const briefRaw = await runAcrossKeysAndModels(
      artDirectorPrompt,
      'Gemini AI - Art Director',
      12000,
      0.85,
      (raw) => {
        const cleaned = String(raw || '')
          .replace(/```(?:json)?/gi, '')
          .replace(/```/g, '')
          .trim();
        const match = cleaned.match(/\{[\s\S]*\}/);
        if (!match) return null;
        const parsed = JSON.parse(match[0]);
        const validHex = (h) => typeof h === 'string' && /^#[0-9a-fA-F]{6}$/.test(h.trim());
        if (
          parsed &&
          parsed.focalSubject &&
          Array.isArray(parsed.palette) &&
          parsed.palette.length >= 4 &&
          parsed.palette.slice(0, 4).every(validHex)
        ) {
          return parsed;
        }
        return null;
      }
    );

    brief = {
      headline: String(briefRaw.headline || brief.headline).trim().slice(0, 30),
      subline: String(briefRaw.subline || brief.subline).trim().slice(0, 44),
      focalSubject: String(briefRaw.focalSubject).trim(),
      palette: briefRaw.palette.slice(0, 4).map((h) => h.trim())
    };
  } catch (err) {
    console.log(`[Gemini AI - Art Director] Using fallback brief: ${err.message}`);
  }

  const [bgCol, surfaceCol, accentCol, inkCol] = brief.palette;

  // Step 2: SVG Illustrator renders clean, structured vector graphics & crisp typography
  const svgPrompt = `Create a crisp, modern, commercial-grade 1200x900 SVG poster graphic.

Creative Brief:
- Business Name: "${bName}"
- Headline: "${brief.headline}"
- Subline: "${brief.subline}"
- Focal Subject & Scene: ${brief.focalSubject}
- Layout: ${chosenLayout}
- Camera / Angle: ${chosenCamera}
- Lighting: ${chosenLighting}
- Style: ${chosenMedium}

Palette & Typography Specs:
- Background: ${bgCol}
- Primary Surface / Card Fill: ${surfaceCol}
- Accent Color: ${accentCol}
- Primary Ink / Text Color: ${inkCol}
- Use <defs> with clean <linearGradient> and soft drop shadow <filter> (feDropShadow) for depth.
- Keep text bold, large, and high-contrast so it stays sharp even at small thumbnail sizes.
- Allowed visible text in the entire SVG: ONLY "${bName}", "${brief.headline}", and "${brief.subline}". Do NOT add extra paragraphs, tag clouds, badges, stars, or religious symbols.
- Keep every <text> element cleanly inside viewBox="0 0 1200 900" with generous padding (at least 64px from edges) and never overlapping the focal illustration.
- Escape "&" as "&amp;" in all text and attributes.

Output ONLY the raw <svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900">...</svg> markup with no markdown fences or extra text.`;

  const svg = await runAcrossKeysAndModels(
    svgPrompt,
    'Gemini AI - SVG',
    22000,
    0.85,
    (raw) => {
      const cleaned = String(raw || '')
        .replace(/```(?:xml|svg|html)?/gi, '')
        .replace(/```/g, '')
        .trim();
      const svgMatch = cleaned.match(/<svg[\s\S]*?<\/svg>/i);
      if (!svgMatch || !svgMatch[0]) return null;

      let out = svgMatch[0].trim();
      if (!/xmlns=/.test(out)) {
        out = out.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
      }
      if (!/viewBox=/.test(out)) {
        out = out.replace('<svg', '<svg viewBox="0 0 1200 900"');
      }
      out = out.replace(/class="([^"]*)"\s+class="[^"]*"/g, 'class="$1"');
      out = out.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g, '&amp;');
      return out;
    }
  );

  recordRecentMemory(memKey, {
    layout: chosenLayout,
    lighting: chosenLighting,
    medium: chosenMedium
  });

  return svg;
}

module.exports = {
  generate2LineAIReply,
  generateAutoPostText,
  generateAiPosterSvg
};
