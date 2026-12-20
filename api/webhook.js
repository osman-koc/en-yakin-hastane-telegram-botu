import 'dotenv/config';
import { getCityAndDistrictFromLocation } from '../services/openstreetmap-api.js';
import { appendUsageDataToGoogleSheets } from '../services/my-api.js';
import { findHospitalsFromDb } from '../services/find-hospital.js';
import queryString from 'query-string';
import { escapeHtml, safeHref } from '../services/telegram-html.js';
import { createRateLimiter } from '../services/rate-limit.js';
import { Bot, session, MemorySessionStorage } from 'grammy';
import { logger } from '../services/logger.js';

const bot = new Bot(process.env.TELEGRAM_BOT_TOKEN);

// Session için başlangıç yapısı
function initialSession() {
  return {
    remainingHospitals: [],
    timestamp: 0
  };
}
// Sessions live in memory only; expire them after 30 minutes so memory cannot grow without bound.
const SESSION_TTL_MS = 30 * 60 * 1000;
const sessionStorage = new MemorySessionStorage(SESSION_TTL_MS);
setInterval(() => {
  for (const key of sessionStorage.readAllKeys()) sessionStorage.read(key);
}, SESSION_TTL_MS).unref();

bot.use(session({
  initial: initialSession,
  storage: sessionStorage
}));

// Without this, one failed reply (e.g. a user blocked the bot) stops long polling for everyone.
bot.catch((err) => {
  logger.error(`Unhandled bot error: ${err.error?.message ?? err.message}`, err.ctx?.chat?.id);
});

// Per chat: at most 10 location lookups per 10 minutes (protects Nominatim and paid APIs).
const locationLimiter = createRateLimiter({ max: 10, windowMs: 10 * 60 * 1000 });

function formatItemLink(item) {
  const href = safeHref(item.googleMapsUrl);
  if (href) return `<a href="${href}">Haritada göster</a>`;
  const fallback = safeHref(`${process.env.GOOGLE_MAPS_URI}&${queryString.stringify({ query: item.address })}`);
  return fallback ? `<a href="${fallback}">Haritada göster</a>` : '';
}

// Mesaj handler
bot.on('message', async (ctx) => {
  try {
    const chatId = ctx.chat.id;
    const messageText = ctx.message.text;
    const toLowerMessage = messageText?.toLowerCase() ?? '';
    var responseMsg = '';
    if (ctx.message.location) {
      if (!locationLimiter.allow(chatId)) {
        await ctx.reply('Çok sık istek gönderdiniz. Lütfen biraz bekleyip tekrar deneyin.');
        return;
      }

      await ctx.reply('Konum bilgisi sorgulanıyor.');
      let locationSuccess = false;
      const latitude = ctx.message.location.latitude;
      const longitude = ctx.message.location.longitude;
      try {
        const { country_code, city, district } = await getCityAndDistrictFromLocation(latitude, longitude);
        if (!country_code || country_code.toLowerCase() !== 'tr') {
          locationSuccess = true;
          responseMsg = 'Konumunuz Türkiye dışındaki bir ülke olarak tespit edildi. Servisimiz şu an için yalnızca Türkiye içerisindeki hastaneler için hizmet vermektedir. İlginiz için teşekkür ederiz.';
        } else if (city && district) {
          logger.info('Location request', chatId);
          locationSuccess = true;
          const userLocation = { latitude, longitude };
          const { hospitals: nearestHospitals, fallback } = await findHospitalsFromDb(city, district, userLocation);
          if (nearestHospitals && nearestHospitals.length > 0) {
            await ctx.reply('Size en yakın hastaneler listeleniyor.');
            await new Promise(resolve => setTimeout(resolve, 200));
            const initialHospitals = nearestHospitals.slice(0, 5);
            for (let i = 0; i < initialHospitals.length; i++) {
              const hospital = initialHospitals[i];
              const hospitalItemMsg = `Hastane adı: ${escapeHtml(hospital.name)}\nTip: ${escapeHtml(hospital.type)}\nAdres: ${escapeHtml(hospital.address)}\n` + formatItemLink(hospital);
              await ctx.reply(hospitalItemMsg, { parse_mode: 'HTML' });
              if (i < initialHospitals.length - 1) {
                await new Promise(resolve => setTimeout(resolve, 500));
              }
            }
            if (nearestHospitals.length > 5) {
              let locationLabel;
              if (fallback === 'city') {
                locationLabel = city;
              } else if (fallback === 'nationwide') {
                locationLabel = 'Konumunuza en yakın';
              } else {
                locationLabel = `${city}/${district}`;
              }
              await ctx.reply(`${locationLabel} için toplam ${nearestHospitals.length} hastane bulundu. Diğer hastaneleri görmek için "Daha Fazla Göster" butonuna tıklayın.`, {
                reply_markup: {
                  inline_keyboard: [[{ text: 'Daha Fazla Göster', callback_data: 'show_more_hospitals' }]]
                }
              });
              ctx.session.remainingHospitals = nearestHospitals.slice(5).map(h => JSON.parse(JSON.stringify(h)));
              ctx.session.timestamp = Date.now();
            }
          } else {
            responseMsg = 'Yakınınızda hastane bulunamadı veya konum bilgisinde bir hata var.';
          }
          try {
            if (process.env.MY_API_URI) {
              const rowData = {
                date: new Date().toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul' }),
                chatId,
                city,
                district
              };
              await appendUsageDataToGoogleSheets(rowData);
            }
          } catch (error) { }
        }
      } catch (error) {
        logger.error(`Unhandled error: ${error.message}`, chatId);
        responseMsg = 'Servislerde oluşan bir hatadan dolayı şu anda isteğinize yanıt alamadım. Konumu doğru gönderdiğinizden eminseniz tekrar deneyebilirsiniz.';
      }
      if (!locationSuccess) {
        responseMsg = 'Konum bilgisi alınamadı. Lütfen daha sonra tekrar deneyin.';
      }
    } else if (toLowerMessage === '/start' || toLowerMessage.includes('merhaba') || toLowerMessage.includes('selam')) {
      responseMsg = 'Hoş geldiniz!\n\nKonumunuzu bota gönderin ve size en yakın olan hastaneleri bulup göndersin.\n\nNot: Bilgileriniz hiçbir yerde kayıt edilmemektedir.';
    } else if (toLowerMessage === '/yardim' || toLowerMessage === '/help') {
      responseMsg = 'Bu bot konumunuza göre size en yakın hastane bilgilerini bulup göndermeye yarar. Bunun için mevcut konumunuzu bota göndermeniz yeterli. Kişisel verileriniz hiçbir yerde kayıt edilmemektedir.'
    } else if (toLowerMessage === '/developer') {
      responseMsg = 'Bu bot [Osman Koç](https://osmankoc.dev/) tarafından geliştirilmiştir.\n\nEğer bir sorun yaşıyorsanız veya öneriniz varsa info@osmankoc.dev adresine mail olarak iletebilirsiniz.';
    } else if (toLowerMessage === '/contact') {
      responseMsg = 'Bir hata veya öneri bildirmek isterseniz info@osmankoc.dev adresine mail gönderebilirsiniz. Şimdiden teşekkürler!'
    } else if (toLowerMessage === 'ping') {
      responseMsg = 'pong';
    } else if (toLowerMessage === 'test') {
      responseMsg = 'Sensin test :)';
    } else if (toLowerMessage.includes('naber') || toLowerMessage.includes('nasılsın')) {
      responseMsg = 'Size yardımcı olmakla meşgulüm. Ben bir chat botu değil, size yakın olan hastaneleri bulup iletmekle görevliyim. Bu nedenle bu tarz sorularınıza yanıt veremeyebilirim. İlginiz için teşekkür ederim.';
    }
    if (responseMsg !== '') {
      await ctx.reply(responseMsg, { parse_mode: 'HTML' });
    }
  } catch (error) {
    logger.error(`Unexpected error: ${error.message}`, ctx.chat?.id);
  }
});

export { bot };

// Callback handler
bot.on('callback_query:data', async (ctx) => {
  const data = ctx.callbackQuery.data;
  const now = Date.now();
  if (data === 'show_more_hospitals') {
    if (!ctx.session.remainingHospitals || ctx.session.remainingHospitals.length === 0) {
      await ctx.reply('Geçici bellek temizlendi. Lütfen konumunuzu tekrar gönderin.');
      return;
    }
    if (!ctx.session.timestamp || now - ctx.session.timestamp > 30 * 60 * 1000) {
      ctx.session.remainingHospitals = [];
      ctx.session.timestamp = 0;
      await ctx.reply('Geçici bellek temizlendi. Lütfen konumunuzu tekrar gönderin.');
      return;
    }
    const remainingHospitals = ctx.session.remainingHospitals;
    ctx.session.remainingHospitals = remainingHospitals.slice(5).map(h => JSON.parse(JSON.stringify(h)));
    ctx.session.timestamp = now;
    for (let i = 0; i < Math.min(5, remainingHospitals.length); i++) {
      const hospital = remainingHospitals[i];
      const hospitalItemMsg = `Hastane adı: ${escapeHtml(hospital.name)}\nTip: ${escapeHtml(hospital.type)}\nAdres: ${escapeHtml(hospital.address)}\n` + formatItemLink(hospital);
      await ctx.reply(hospitalItemMsg, { parse_mode: 'HTML' });
      if (i < Math.min(5, remainingHospitals.length) - 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    if (ctx.session.remainingHospitals.length > 0) {
      await ctx.reply('Daha fazla hastane görmek için tekrar "Daha Fazla Göster" butonuna tıklayın.', {
        reply_markup: {
          inline_keyboard: [[{ text: 'Daha Fazla Göster', callback_data: 'show_more_hospitals' }]]
        }
      });
    } else {
      ctx.session.remainingHospitals = [];
      ctx.session.timestamp = 0;
    }
  }
});
