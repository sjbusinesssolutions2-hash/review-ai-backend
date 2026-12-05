const { GoogleGenAI } = require('@google/genai');

const rawKeysInput = process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '';
const geminiKeys = rawKeysInput
  .split(',')
  .map((k) => k.trim())
  .filter((k) => k.startsWith('AQ.'));

console.log(`[Gemini AI] Loaded ${geminiKeys.length} valid API key(s).`);

const MODELS_TO_TRY = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-hydrogen'
];

// Lightweight in-memory tracker to steer away from recent consecutive choices
const recentByBusiness = new Map();

function getRecentMemory(key) {
  return (
    recentByBusiness.get(key) || {
      angles: [],
      layouts: [],
      lighting: [],
      mediums: [],
      headlines: [],
      scenes: []
    }
  );
}

function recordRecentMemory(key, entry = {}) {
  const prev = getRecentMemory(key);
  const next = {
    angles: [entry.angle, ...prev.angles].filter(Boolean).slice(0, 6),
    layouts: [entry.layout, ...prev.layouts].filter(Boolean).slice(0, 6),
    lighting: [entry.lighting, ...prev.lighting].filter(Boolean).slice(0, 6),
    mediums: [entry.medium, ...prev.mediums].filter(Boolean).slice(0, 6),
    headlines: [entry.headline, ...prev.headlines].filter(Boolean).slice(0, 8),
    scenes: [entry.scene, ...prev.scenes].filter(Boolean).slice(0, 8)
  };
  recentByBusiness.set(key, next);
}

function pickUnseen(list, recentList = []) {
  const unused = list.filter((item) => !recentList.includes(item));
  const pool = unused.length > 0 ? unused : list;
  return pool[Math.floor(Math.random() * pool.length)];
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    return response.candidates[0].content.parts.map((p) => p.text || '').join('');
  }
  return '';
}

async function callGeminiWithBackoff(
  aiClient,
  model,
  prompt,
  timeoutMs = 15000,
  maxRetries = 1,
  temperature = 1.0
) {
  let attempt = 0;

  while (true) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await aiClient.models.generateContent({
        model,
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

async function runAcrossKeysAndModels(
  prompt,
  logTag,
  timeoutMs = 15000,
  temperature = 1.0,
  parser = null
) {
  if (!geminiKeys || geminiKeys.length === 0) {
    throw new Error('No valid Gemini API keys configured.');
  }

  let lastError = 'Unknown error';

  for (const model of MODELS_TO_TRY) {
    for (let k = 0; k < geminiKeys.length; k++) {
      const aiClient = new GoogleGenAI({ apiKey: geminiKeys[k] });
      try {
        const rawText = await callGeminiWithBackoff(
          aiClient,
          model,
          prompt,
          timeoutMs,
          1,
          temperature
        );
        if (rawText && rawText.trim().length > 0) {
          if (parser) {
            const parsed = parser(rawText);
            if (parsed) return parsed;
            lastError = `Model ${model} returned unparseable output`;
            console.log(
              `[${logTag}] Key ${k + 1}/${geminiKeys.length} (${model}) output format mismatch, trying next...`
            );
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

function escapeXmlText(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isBalancedTagSvg(svgStr) {
  if (!/<svg\b[^>]*>[\s\S]*<\/svg>\s*$/i.test(svgStr)) return false;

  const noComments = svgStr
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');

  const openGroups = (noComments.match(/<g\b(?![^>]*\/\s*>)/gi) || []).length;
  const closeGroups = (noComments.match(/<\/g\s*>/gi) || []).length;

  if (openGroups !== closeGroups) return false;
  if (/<(?:script|foreignObject|iframe|object|embed)\b/i.test(noComments)) return false;

  return true;
}

function buildSafeFallbackSvg(
  titleText,
  subtitleText,
  bgHex = '#1b3b2b',
  accentHex = '#d96b27'
) {
  const safeBg = /^#[0-9a-fA-F]{6}$/.test(bgHex) ? bgHex : '#1b3b2b';
  const safeAccent = /^#[0-9a-fA-F]{6}$/.test(accentHex) ? accentHex : '#d96b27';

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${safeBg}" />
      <stop offset="100%" stop-color="#111827" />
    </linearGradient>
  </defs>
  <rect width="1200" height="900" fill="url(#bgGrad)" />
  <rect x="72" y="72" width="1056" height="756" rx="24" fill="none" stroke="${safeAccent}" stroke-width="3" opacity="0.75" />
  <rect x="120" y="290" width="120" height="8" rx="4" fill="${safeAccent}" />
  <text x="120" y="370" fill="#ffffff" font-family="Arial, Helvetica, sans-serif" font-size="56" font-weight="700">${escapeXmlText(String(titleText || 'Built To Perform').slice(0, 34))}</text>
  <text x="120" y="435" fill="#e5e7eb" font-family="Arial, Helvetica, sans-serif" font-size="28">${escapeXmlText(String(subtitleText || '').slice(0, 64))}</text>
</svg>`;
}

// 1. Review Replies (Model-outer, Key-inner rotation)
async function generate2LineAIReply(
  businessName,
  reviewerName,
  starRating,
  comment,
  supportEmail = '',
  supportPhone = ''
) {
  if (!geminiKeys || geminiKeys.length === 0) {
    console.error('[Gemini AI] No valid AQ. API keys found in environment variables.');
    return null;
  }

  const cleanComment = comment && comment.trim() !== '' ? comment.trim() : 'Great service!';
  const cleanName =
    reviewerName && reviewerName.trim() !== '' ? reviewerName.trim().split(' ')[0] : 'customer';

  let prompt = '';

  if (starRating <= 3) {
    const contactInfo = [
      supportEmail ? `email (${supportEmail})` : '',
      supportPhone ? `phone (${supportPhone})` : ''
    ]
      .filter(Boolean)
      .join(' or ');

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
async function generateAutoPostText(
  locationName,
  category,
  topics,
  enableFestivals,
  enableReviewSpotlights
) {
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

// 3. Two-Step Art Director + Distinct Editorial SVG Poster Generator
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

  const layouts = [
    'Asymmetric split-screen: left 42% solid rich color panel with stacked white headline & business name, right 58% full-bleed framed scene',
    'Top-to-bottom editorial magazine layout: crisp header bar with business name, bold wide headline across upper third, expansive scene filling bottom two-thirds',
    'Swiss grid poster: large clean typography anchored on left column with subtle accent rule, layered geometric scene occupying right half',
    'Floating dark/light bottom caption card over an atmospheric full-bleed background scene with generous upper breathing space',
    'Diagonal architectural split: angled divider separating clean typographic zone from a detailed craft/service scene',
    'Framed gallery card: generous outer border margin, bold headline top-left, focal multi-object composition bottom-right'
  ];

  const sceneDirectives = [
    'Macro close-up detail shot focusing on craftsmanship, textures, tools, and fine materials in action',
    'Organized workbench / service counter flat-lay or angled tabletop arrangement of 3–4 authentic industry tools and materials',
    'Before-and-after / care-and-restoration contrast showing careful preparation, maintenance, and finished quality',
    'Environment & atmosphere scene showing the workshop, studio, or customer space bathed in directional light',
    'Dynamic angled action composition showing precision equipment, protective gear, or finished signature work',
    'Minimalist still-life arrangement pairing the core item with authentic accessories and clean geometric framing'
  ];

  const colorMoods = [
    'Warm sandstone & deep forest green with burnt terracotta accent',
    'Crisp slate charcoal & warm amber gold on clean off-white',
    'Rich cobalt blue & warm ivory with energetic coral-orange accent',
    'Deep espresso brown & sage olive on soft warm parchment',
    'Modern midnight teal & brass yellow on cool alabaster',
    'Bold crimson-brick & charcoal ink on clean studio stone'
  ];

  const lightingOptions = [
    'Crisp morning sunlight casting clean diagonal window shadows',
    'Warm golden-hour side lighting with rich depth gradients',
    'Bright high-key studio daylight with soft contact shadows',
    'Moody dramatic workshop spotlighting with warm rim highlights'
  ];

  const chosenLayout = pickUnseen(layouts, memory.layouts);
  const chosenScene = pickUnseen(sceneDirectives, memory.scenes);
  const chosenMood = colorMoods[Math.floor(Math.random() * colorMoods.length)];
  const chosenLighting = pickUnseen(lightingOptions, memory.lighting);

  const festivalContext = enableFestivals
    ? `Subtly reflect ${currentDate} season/weather or non-religious occasion in mood/colors (strictly NO religious symbols).`
    : 'Timeless, authentic commercial mood.';

  const avoidNotes = [
    memory.headlines.length
      ? `BANNED HEADLINES (already used—write something completely fresh): ${memory.headlines.join(' | ')}.`
      : '',
    memory.scenes.length
      ? `BANNED SCENES (already used—do NOT repeat): ${memory.scenes.join(' | ')}.`
      : '',
    memory.layouts.length ? `Avoid these recent layouts: ${memory.layouts.join(' ; ')}.` : ''
  ]
    .filter(Boolean)
    .join('\n');

  const artDirectorPrompt = `You are a senior brand Art Director designing a unique 1200x900 commercial SVG poster for "${bName}" (Category: "${bCat}").

Today's Creative Brief Inputs:
- Focus Topic: "${rawTopic}"
- Mandatory Scene Approach: ${chosenScene}
- Mandatory Layout Architecture: ${chosenLayout}
- Color Mood Direction: ${chosenMood}
- Lighting Direction: ${chosenLighting}
- Seasonal Note: ${festivalContext}
${avoidNotes}

STRICT CREATIVE RULES:
1. NEVER use generic clichés like "Craft You Can Trust", "Quality You Can Trust", "Precision Service", or "Excellence in Every...". Invent a specific, concrete 2-to-4 word headline tied directly to "${rawTopic}" or the scene (e.g., for bat care: "Seasoned Willow Care", "Balance & Power", "Ready For Match Day", "Grain & Grip").
2. NEVER draw a single lone object floating straight up-and-down in the center of a blank box. Follow the Mandatory Scene Approach (${chosenScene}) with 2–4 well-proportioned, realistic vector elements, depth layers, and environment context.
3. Avoid complex human hands/fingers or tiny unreadable micro-labels.
4. Ensure high contrast between background, surface, accent, and text colors.

Output ONLY valid JSON (no markdown fences) with exact keys:
{
  "headline": "string (2-4 specific, punchy words)",
  "subline": "string (3-6 concrete words describing the service/benefit)",
  "focalSubject": "string (2 detailed sentences specifying exact objects, angles, background layers, and placement)",
  "palette": ["#bgHex", "#surfaceHex", "#accentHex", "#textHex"]
}`;

  const topicWords = rawTopic.split(/[,|-]/)[0].trim().split(/\s+/).slice(0, 3).join(' ');
  let brief = {
    headline: topicWords ? `${topicWords} Care`.slice(0, 28) : 'Built To Perform',
    subline: `${bCat} specialists in ${rawTopic.slice(0, 26)}`,
    focalSubject: `${chosenScene} tailored specifically to ${bName} (${bCat}) and ${rawTopic}, featuring layered foreground and background elements.`,
    palette: ['#f7f5f0', '#1b3b2b', '#d96b27', '#18181b']
  };

  try {
    const briefRaw = await runAcrossKeysAndModels(
      artDirectorPrompt,
      'Gemini AI - Art Director',
      12000,
      1.0,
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
          parsed.headline &&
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
      headline: String(briefRaw.headline).trim().slice(0, 32),
      subline: String(briefRaw.subline || brief.subline).trim().slice(0, 46),
      focalSubject: String(briefRaw.focalSubject).trim(),
      palette: briefRaw.palette.slice(0, 4).map((h) => h.trim())
    };
  } catch (err) {
    console.log(`[Gemini AI - Art Director] Using fallback brief: ${err.message}`);
  }

  const [bgCol, surfaceCol, accentCol] = brief.palette;

  const svgPrompt = `Build a crisp, modern, commercial-grade 1200x900 SVG poster graphic.

Visual & Copy Specification:
- Business Name: "${bName}"
- Headline: "${brief.headline}"
- Subline: "${brief.subline}"
- Scene & Composition: ${brief.focalSubject}
- Layout Structure: ${chosenLayout}
- Lighting: ${chosenLighting}
- Colors: Background ${bgCol}, Secondary Surface ${surfaceCol}, Accent ${accentCol}

Craft & Legibility Requirements:
- Use <defs> with multi-stop <linearGradient> / <radialGradient> fills and soft <filter> shadows (feDropShadow) for authentic depth.
- Compose a rich, well-proportioned scene with foreground, midground, and background structure—never a single tiny floating stick in empty space.
- Visible text MUST ONLY be "${bName}", "${brief.headline}", and "${brief.subline}". Zero extra text boxes, fake badges, star ratings, or religious symbols.
- Keep all <text> elements large, crisp, high-contrast, inside x=64..1136 and y=72..836, and never overlapping the main illustration.
- Escape "&" as "&amp;".

Output ONLY raw <svg xmlns="http://www.w3.org/2000/svg" width="1200" height="900" viewBox="0 0 1200 900">...</svg> with no markdown fences or commentary.`;

  let svg;
  try {
    svg = await runAcrossKeysAndModels(
      svgPrompt,
      'Gemini AI - SVG',
      22000,
      0.95,
      (raw) => {
        const cleaned = String(raw || '')
          .replace(/```(?:xml|svg|html)?/gi, '')
          .replace(/```/g, '')
          .trim();
        const svgMatch = cleaned.match(/<svg\b[\s\S]*?<\/svg>/i);
        if (!svgMatch || !svgMatch[0]) return null;

        let out = svgMatch[0].trim();
        if (!/\bxmlns=/.test(out)) {
          out = out.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
        }
        if (!/\bviewBox=/.test(out)) {
          out = out.replace(/<svg\b/, '<svg viewBox="0 0 1200 900"');
        }
        if (!/\bwidth=/.test(out)) {
          out = out.replace(/<svg\b/, '<svg width="1200"');
        }
        if (!/\bheight=/.test(out)) {
          out = out.replace(/<svg\b/, '<svg height="900"');
        }

        out = out.replace(
          /(<[^>]+?)\bclass="([^"]*)"([^>]*?)\bclass="[^"]*"/gi,
          '$1class="$2"$3'
        );
        out = out.replace(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/g, '&amp;');
        out = out.replace(/(<text\b[^>]*>)([\s\S]*?)(<\/text>)/gi, (_, open, body, close) => {
          const safeBody = body.replace(/<(?![a-zA-Z/!])/g, '&lt;');
          return `${open}${safeBody}${close}`;
        });

        return isBalancedTagSvg(out) ? out : null;
      }
    );
  } catch (err) {
    console.warn(`[Gemini AI - SVG] Using fallback SVG: ${err.message}`);
    svg = buildSafeFallbackSvg(brief.headline, brief.subline, bgCol, accentCol);
  }

  if (!svg || !isBalancedTagSvg(svg)) {
    svg = buildSafeFallbackSvg(brief.headline, brief.subline, bgCol, accentCol);
  }

  recordRecentMemory(memKey, {
    layout: chosenLayout,
    lighting: chosenLighting,
    headline: brief.headline,
    scene: chosenScene
  });

  return svg;
}

module.exports = {
  generate2LineAIReply,
  generateAutoPostText,
  generateAiPosterSvg
};
