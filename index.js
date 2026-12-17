require('dotenv').config();
const express = require('express');
const app = express();
const mongoose = require('mongoose');
const {
    Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder,
    EmbedBuilder, Partials, ActionRowBuilder, ButtonBuilder, ButtonStyle,
    ChannelType, PermissionFlagsBits, AttachmentBuilder
} = require('discord.js');
const ms = require('ms');

// ==========================================
// 1. CONFIG & SETTINGS
// ==========================================
const CONFIG = {
    GUILD_ID: '1436668953173688434',
    DEFAULT_PARENT: '1527688497593585746',
    SORSOLAS_PARENTS: ['1534568444974862506', '1534631388211445891'],
    PARTNER_PARENTS: ['1534568268956827758'],
    REMINDER_CHANNEL: '1546794386581356584',
    REMINDER_ROLE: '1546794488372924476',
    BOOSTER_ROLE: '1449473778386997311',
    STAFF_ROLE: '1436671411178569832',
    MEMBER_ROLE: '1486847637134246139',
    FIXED_USER_ID: '1127950309247942797' // 👑 Fejlesztő / Tulajdonos ID
};

let isMaintenanceMode = false;

process.on('uncaughtException', (err) => {
    console.error('⚠️ ELKAPOTT FATÁLIS HIBA (a bot nem áll le):', err);
});

process.on('unhandledRejection', (reason) => {
    console.error('⚠️ ELKAPOTT ASZINKRON HIBA (a bot nem áll le):', reason);
});

// ==========================================
// 2. DATABASE & MODELS
// ==========================================
mongoose.connect(process.env.MONGODB_URI)
    .then(() => console.log('✅ Adatbázis csatlakoztatva!'))
    .catch(err => console.error('❌ DB hiba:', err));

const Marriage = mongoose.model('Marriage', new mongoose.Schema({
    guildId: String,
    user1: String,
    user2: String,
    marriedAt: { type: Number, default: Date.now }
}));

const Invite = mongoose.model('Invite', new mongoose.Schema({
    guildId: String,
    userId: String,
    invites: Number
}));

const Giveaway = mongoose.model('Giveaway', new mongoose.Schema({
    messageId: String,
    channelId: String,
    guildId: String,
    endTime: Number,
    prize: String,
    winnerCount: Number,
    boosterBonus: Number,
    ended: { type: Boolean, default: false }
}));

app.get('/', (req, res) => res.send('OK'));
app.listen(process.env.PORT || 3000);

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.GuildMembers
    ],
    partials: [Partials.Message, Partials.Channel, Partials.Reaction]
});

// MEMÓRIA TÁROLÓK
const activeRps = new Map();
const activeRoulette = new Map();
const activeWordChains = new Map(); // channelId -> { lastWord, lastUserId, usedWords: Set, count }
const activeBombs = new Map();      // channelId -> { holderId, timeout, msgId, passes, startBombTimer }
const pendingMarriages = new Map();
const commandCooldowns = new Map();

// ==========================================
// 3. HELPER LOGIC
// ==========================================
function drawWinners(participants, count) {
    const winners = [];
    let list = [...participants];
    for (let i = 0; i < count && list.length; i++) {
        const total = list.reduce((s, p) => s + p.weight, 0);
        let r = Math.random() * total;
        for (let j = 0; j < list.length; j++) {
            r -= list[j].weight;
            if (r <= 0) {
                winners.push(list[j].id);
                list.splice(j, 1);
                break;
            }
        }
    }
    return winners;
}

const updateStatus = (g) => {
    if (!g) return;
    if (isMaintenanceMode) {
        client.user.setPresence({ activities: [{ name: `🛑 BOT LEÁLLÍTVA / KARBANTARTÁS`, type: 0 }], status: 'dnd' });
    } else {
        client.user.setPresence({ activities: [{ name: `👥 ${g.memberCount} tag | /rulett /bomb /szolanc`, type: 4 }], status: 'online' });
    }
};

// ==========================================
// 4. TICKET MANAGEMENT
// ==========================================
async function auditAndFixCategories(guild, categoryType) {
    if (categoryType === 'sima') {
        await auditAndFixCategories(guild, 'sorsolas');
        await auditAndFixCategories(guild, 'partner');
        return;
    }
    const parents = categoryType === 'sorsolas' ? CONFIG.SORSOLAS_PARENTS : CONFIG.PARTNER_PARENTS;
    const suffix = categoryType === 'sorsolas' ? 'nyeremeny' : 'partner';

    let channels = [];
    for (const pId of parents) {
        const catChannels = guild.channels.cache.filter(c => c.parentId === pId).sort((a, b) => a.position - b.position);
        catChannels.forEach(c => channels.push(c));
    }
    guild.channels.cache.filter(c => !parents.includes(c.parentId) && c.name.includes(`-${suffix}-`)).forEach(c => channels.push(c));

    for (let i = 0; i < channels.length; i++) {
        const ch = channels[i];
        const num = i + 1;
        const catIdx = Math.floor(i / 50);

        let targetParentId = parents[catIdx];
        if (!targetParentId) {
            const baseCat = guild.channels.cache.get(parents[0]);
            const newCat = await guild.channels.create({
                name: `🎁 Nyereményjáték (${parents.length + 1})`,
                type: ChannelType.GuildCategory,
                permissionOverwrites: baseCat ? baseCat.permissionOverwrites.cache.map(p => ({ id: p.id, allow: p.allow, deny: p.deny })) : []
            });
            parents.push(newCat.id);
            targetParentId = newCat.id;
        }

        let cleanUser = ch.name.replace(/^ticket-/, '').replace(new RegExp(`-${suffix}-\\d+$`), '').split('-')[0] || 'user';
        const expectedName = `${cleanUser}-${suffix}-${num}`;

        if (ch.parentId !== targetParentId) await ch.setParent(targetParentId, { lockPermissions: false }).catch(() => {});
        if (ch.name !== expectedName) await ch.setName(expectedName).catch(() => {});
    }
}

async function moveTicketCategory(channel, guild, type) {
    const userOverwrites = channel.permissionOverwrites.cache.filter(o => o.id !== guild.id && o.id !== client.user.id);
    if (type === 'sima') {
        let cleanUser = channel.name.replace(/^ticket-/, '').replace(/-(nyeremeny|partner)-\d+$/, '').split('-')[0] || 'user';
        await channel.setParent(CONFIG.DEFAULT_PARENT, { lockPermissions: false });
        await channel.setName(`ticket-${cleanUser}`);
        for (const [id] of userOverwrites) await channel.permissionOverwrites.edit(id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }).catch(() => {});
        setTimeout(() => auditAndFixCategories(guild, 'sima'), 1000);
        return { categoryName: 'Alapértelmezett Ticket' };
    }

    const parents = type === 'sorsolas' ? CONFIG.SORSOLAS_PARENTS : CONFIG.PARTNER_PARENTS;
    let targetCatId = parents[0];
    for (const pId of parents) {
        const cat = guild.channels.cache.get(pId);
        if (cat && guild.channels.cache.filter(c => c.parentId === cat.id).size < 50) { targetCatId = cat.id; break; }
    }

    await channel.setParent(targetCatId, { lockPermissions: false });
    for (const [id] of userOverwrites) await channel.permissionOverwrites.edit(id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true }).catch(() => {});
    setTimeout(() => auditAndFixCategories(guild, type), 1000);
    return { categoryName: type === 'sorsolas' ? 'Nyereményjáték' : 'Partner' };
}

// ==========================================
// 5. TIMERS (GIVEAWAY & VÁNDORKERESKEDŐ)
// ==========================================
async function endGiveaway(gwData) {
    try {
        const checkDb = await Giveaway.findOne({ messageId: gwData.messageId });
        if (!checkDb) return;
        const guild = client.guilds.cache.get(gwData.guildId);
        const channel = guild?.channels.cache.get(gwData.channelId);
        const message = await channel?.messages.fetch(gwData.messageId).catch(() => null);
        if (!guild || !channel || !message) return;

        const reaction = message.reactions.cache.get('🎉');
        let validUsers = [];
        if (reaction) {
            let lastId;
            while (true) {
                const fetched = await reaction.users.fetch({ limit: 100, after: lastId });
                if (!fetched.size) break;
                validUsers.push(...fetched.filter(u => !u.bot).map(u => u.id));
                lastId = fetched.last().id;
                if (fetched.size < 100) break;
            }
        }

        if (!validUsers.length) {
            const endEmbed = EmbedBuilder.from(message.embeds[0]).setDescription('A nyereményjáték lezárult!').addFields({ name: 'Nyertes(ek)', value: 'Nincs résztvevő 😢' });
            await message.edit({ embeds: [endEmbed] });
            await channel.send('A nyereményjáték véget ért, de senki sem jelentkezett.');
        } else {
            const members = await guild.members.fetch({ user: validUsers }).catch(() => new Map());
            const participants = validUsers.map(uId => ({ id: uId, weight: members.get(uId)?.premiumSince ? 100 + gwData.boosterBonus : 100 }));
            const winners = drawWinners(participants, gwData.winnerCount);
            const mentions = winners.map(id => `<@${id}>`).join(' ');

            let embedVal = mentions.length > 1000 ? `🎉 **${winners.length} nyertes kisorsolva!**` : mentions;
            await message.edit({ embeds: [EmbedBuilder.from(message.embeds[0]).setDescription('A nyereményjáték lezárult!').addFields({ name: 'Nyertes(ek)', value: embedVal })] });

            const header = `🎉 **Gratulálok a nyerteseknek!** 🎉\n🎁 **Nyeremény:** ${gwData.prize}\n👑 **Nyertes(ek):**\n`;
            if ((header + mentions).length <= 2000) await channel.send(`${header}${mentions}`);
            else {
                await channel.send(header);
                let msg = "";
                for (const wId of winners) {
                    if ((msg + `<@${wId}> `).length > 1900) { await channel.send(msg); msg = ""; }
                    msg += `<@${wId}> `;
                }
                if (msg) await channel.send(msg);
            }
        }
        checkDb.ended = true;
        await checkDb.save();
    } catch (e) { console.error(e); }
}

// 🛒 VÁNDORKERESKEDŐ RIASZTÁS (16:00 és 20:00)
let lastTriggeredMinute = '';
setInterval(async () => {
    const timeStr = new Date().toLocaleTimeString('hu-HU', { timeZone: 'Europe/Budapest', hour: '2-digit', minute: '2-digit', hour12: false });
    const isVandor = ['15:58', '15:59', '16:00', '19:58', '19:59', '20:00'].includes(timeStr);

    if (isVandor && lastTriggeredMinute !== timeStr) {
        lastTriggeredMinute = timeStr;
        const channel = client.channels.cache.get(CONFIG.REMINDER_CHANNEL);

        if (channel) {
            const eventTime = ['15:58', '15:59', '16:00'].includes(timeStr) ? '16:00' : '20:00';
            const count = Math.floor(Math.random() * 3) + 4;
            for (let i = 0; i < count; i++) {
                await channel.send({
                    content: `🔥 🛒 **AKCIÓ / RIASZTÁS! MEGÉRKEZETT A VÁNDORKERESKEDŐ! (${eventTime})** 🛒 🔥\n> 💸 *Ne hagyd ki a ritka ajánlatokat és az exkluzív cuccokat!*\n<@&${CONFIG.REMINDER_ROLE}>`
                }).catch(() => {});
                await new Promise(r => setTimeout(r, 1500));
            }
        }
    }
}, 10000);

// ==========================================
// 6. SLASH COMMANDS REGISTRATION
// ==========================================
const ADMIN_PERM = PermissionFlagsBits.ManageGuild.toString();

const commands = [
    new SlashCommandBuilder().setName('giveaway').setDescription('Nyereményjáték parancsok').setDefaultMemberPermissions(ADMIN_PERM).setDMPermission(false)
        .addSubcommand(s => s.setName('start').setDescription('Indítás').addStringOption(o => o.setName('duration').setDescription('Időtartam').setRequired(true)).addStringOption(o => o.setName('prize').setDescription('Nyeremény').setRequired(true)).addIntegerOption(o => o.setName('winners').setDescription('Nyertesek').setRequired(true).setMinValue(1)).addIntegerOption(o => o.setName('booster_bonus').setDescription('Booster bónusz %')))
        .addSubcommand(s => s.setName('reroll').setDescription('Újrasorsolás').addStringOption(o => o.setName('message_id').setDescription('Üzenet ID').setRequired(true)).addIntegerOption(o => o.setName('winners').setDescription('Új nyertesek')))
        .addSubcommand(s => s.setName('end').setDescription('Leállítás').addStringOption(o => o.setName('message_id').setDescription('Üzenet ID').setRequired(true))),
    new SlashCommandBuilder().setName('ticket').setDescription('Ticket parancsok').setDefaultMemberPermissions(ADMIN_PERM).setDMPermission(false)
        .addSubcommand(s => s.setName('setup').setDescription('Panel elküldése'))
        .addSubcommand(s => s.setName('sorsolas').setDescription('Nyereményjáték kategóriába'))
        .addSubcommand(s => s.setName('partner').setDescription('Partner kategóriába'))
        .addSubcommand(s => s.setName('sima').setDescription('Vissza az alapértelmezett kategóriába')),

    // Admin fun parancsok
    new SlashCommandBuilder().setName('fakeban').setDescription('Troll kamu kitiltás').setDefaultMemberPermissions(ADMIN_PERM).setDMPermission(false).addUserOption(o => o.setName('user').setDescription('Felhasználó').setRequired(true)).addStringOption(o => o.setName('reason').setDescription('Indok')),
    new SlashCommandBuilder().setName('nitro').setDescription('Ingyen Discord Nitro ajándék (kamu)').setDefaultMemberPermissions(ADMIN_PERM).setDMPermission(false),
    new SlashCommandBuilder().setName('mock').setDescription('Spongyabob gúnyolódó szöveg').setDefaultMemberPermissions(ADMIN_PERM).setDMPermission(false).addStringOption(o => o.setName('text').setDescription('A szöveg').setRequired(true)),
    new SlashCommandBuilder().setName('roast').setDescription('Vicces beszólogatás').setDefaultMemberPermissions(ADMIN_PERM).setDMPermission(false).addUserOption(o => o.setName('user').setDescription('Kinek szóljon?').setRequired(true)),
    new SlashCommandBuilder().setName('rate').setDescription('Értékelj bármit').setDefaultMemberPermissions(ADMIN_PERM).setDMPermission(false).addStringOption(o => o.setName('thing').setDescription('Mit értékeljen?').setRequired(true)),

    // Mindenki számára elérhető közösségi & fun parancsok
    new SlashCommandBuilder().setName('invites').setDescription('Meghívók').addUserOption(o => o.setName('user').setDescription('Felhasználó')),
    new SlashCommandBuilder().setName('iq').setDescription('IQ teszt').addUserOption(o => o.setName('user').setDescription('Felhasználó')),
    new SlashCommandBuilder().setName('meret').setDescription('Méret teszt').addUserOption(o => o.setName('user').setDescription('Felhasználó')),
    new SlashCommandBuilder().setName('ship').setDescription('Kiszámolja, hány százalékban illik össze két tag!')
        .addUserOption(o => o.setName('user1').setDescription('Első felhasználó').setRequired(true))
        .addUserOption(o => o.setName('user2').setDescription('Második felhasználó').setRequired(true)),
    new SlashCommandBuilder().setName('simp').setDescription('Megnézi, mennyire simp az adott felhasználó!')
        .addUserOption(o => o.setName('user').setDescription('Felhasználó')),
    new SlashCommandBuilder().setName('mostlikely').setDescription('Bedob egy "Ki a legvalószínűbb..." kérdést szavazással!'),
    new SlashCommandBuilder().setName('marry').setDescription('Házassági ajánlat küldése egy tagnak!')
        .addUserOption(o => o.setName('user').setDescription('Akit feleségül/férjül szeretnél venni').setRequired(true)),
    new SlashCommandBuilder().setName('divorce').setDescription('Válás a jelenlegi házastársadtól'),
    new SlashCommandBuilder().setName('marriage').setDescription('Megmutatja, ki kivel van összeházasodva')
        .addUserOption(o => o.setName('user').setDescription('Felhasználó')),
    new SlashCommandBuilder().setName('rps').setDescription('Gombos Kő-Papír-Olló párbaj egy másik taggal!')
        .addUserOption(o => o.setName('user').setDescription('Kihívott játékos').setRequired(true)),
    new SlashCommandBuilder().setName('rulett').setDescription('Többjátékos Orosz Rulett (a vesztes 1 perc timeoutot kap!)'),
    new SlashCommandBuilder().setName('snitch').setDescription('Besúg egy véletlenszerű „titkot” valamelyik tagról!'),
    new SlashCommandBuilder().setName('szolanc').setDescription('Szólánc játék indítása / leállítása a csatornában!'),
    new SlashCommandBuilder().setName('bomb').setDescription('Ketyegő bomba – passzold tovább, mielőtt felrobban (1 perc timeout)!')
].map(c => c.toJSON());

// ==========================================
// 7. BOT READY & BASIC LISTENERS
// ==========================================
client.once('ready', async () => {
    console.log(`Sikeresen elindult: ${client.user.tag}`);
    try {
        await new REST({ version: '10' }).setToken(process.env.TOKEN).put(Routes.applicationGuildCommands(client.user.id, CONFIG.GUILD_ID), { body: commands });
        console.log('✅ Slash parancsok frissítve!');
    } catch (err) { console.error(err); }

    updateStatus(client.guilds.cache.first());

    const active = await Giveaway.find({ ended: false });
    const now = Date.now();
    for (const gw of active) {
        const rem = gw.endTime - now;
        rem <= 0 ? endGiveaway(gw) : setTimeout(() => endGiveaway(gw), rem);
    }
});

client.on('guildMemberAdd', async (m) => {
    updateStatus(m.guild);
    try {
        const invs = await m.guild.invites.fetch();
        const inv = invs.find(i => i.uses > 0);
        if (inv) {
            let data = await Invite.findOne({ guildId: m.guild.id, userId: inv.inviter.id }) || new Invite({ guildId: m.guild.id, userId: inv.inviter.id, invites: 0 });
            data.invites += 1;
            await data.save();
        }
    } catch (e) {}
});
client.on('guildMemberRemove', (m) => updateStatus(m.guild));

client.on('messageCreate', async (m) => {
    if (m.author.bot || !m.guild) return;
    const raw = m.content.trim();
    const lowerCmd = raw.toLowerCase();

    // 🛑 BOT LEÁLLÍTÁS ÉS INDÍTÁS KEZELÉS (.botstop / .botstart)
    if (lowerCmd === '.botstop' || lowerCmd === '.botstart') {
        if (m.author.id !== CONFIG.FIXED_USER_ID) {
            return m.reply('❌ Nincs jogosultságod ehhez a parancshoz! Kizárólag a bot tulajdonosa indíthatja el vagy állíthatja le.').catch(() => {});
        }
        if (lowerCmd === '.botstop') {
            isMaintenanceMode = true;
            updateStatus(m.guild);
            return m.reply('🛑 **BOT TELJESEN LEÁLLÍTVA!** A parancsok lezárva mindenkinek!').catch(() => {});
        } else {
            isMaintenanceMode = false;
            updateStatus(m.guild);
            return m.reply('🚀 **BOT ELINDÍTVA!** A bot újra használható mindenki számára!').catch(() => {});
        }
    }

    // 🔤 SZÓLÁNC FIGYELŐ (Ha fut a /szolanc ebben a csatornában)
    if (activeWordChains.has(m.channel.id) && !lowerCmd.startsWith('.') && !lowerCmd.startsWith('/')) {
        const word = lowerCmd.split(/\s+/)[0];
        if (/^[a-záéíóöőúüű]+$/i.test(word) && word.length >= 2) {
            const chain = activeWordChains.get(m.channel.id);
            const expectedChar = chain.lastWord.slice(-1);

            if (m.author.id === chain.lastUserId) {
                return m.react('⏳').catch(() => {});
            }
            if (chain.usedWords.has(word)) {
                return m.react('🔁').catch(() => {});
            }
            if (word[0] !== expectedChar) {
                return m.react('❌').catch(() => {});
            }

            chain.lastWord = word;
            chain.lastUserId = m.author.id;
            chain.usedWords.add(word);
            chain.count += 1;
            return m.react('✅').catch(() => {});
        }
    }

    if (Math.random() < 0.015) m.react(Math.random() < 0.5 ? '🤡' : '🤓').catch(() => {});
    if (lowerCmd === 'mikor') return m.reply('Majd ha piros hó esik! 🤡').catch(() => {});
    if (lowerCmd === 'miért' || lowerCmd === 'miert') return m.reply('Mert csak! 🤫').catch(() => {});

    if (['.sorsolas', '.partner', '.sima'].includes(lowerCmd)) {
        await m.delete().catch(() => {});
        if (!m.member?.roles?.cache?.has(CONFIG.STAFF_ROLE) && m.author.id !== CONFIG.FIXED_USER_ID) {
            const r = await m.channel.send('❌ Nincs jogosultságod!');
            return setTimeout(() => r.delete().catch(() => {}), 3000);
        }
        try {
            const res = await moveTicketCategory(m.channel, m.guild, lowerCmd.replace('.', ''));
            const r = await m.channel.send(`✅ Ticket áthelyezve ide: **${res.categoryName}**!`);
            setTimeout(() => r.delete().catch(() => {}), 4000);
        } catch (err) {
            const r = await m.channel.send(`❌ Hiba: ${err.message || 'Ellenőrizd a bot jogait!'}`);
            setTimeout(() => r.delete().catch(() => {}), 5000);
        }
    }
});

// ==========================================
// 8. ADATOK & INTERACTION HANDLERS
// ==========================================
const MOST_LIKELY_QUESTIONS = [
    'Ki fog elsőként elaludni voice-ban?',
    'Ki a legvalószínűbb, hogy 10 perc késéssel jön játszani?',
    'Ki szokott a legtöbbet rage-elni játék közben?',
    'Ki lesz a szerver legnagyobb bohóca ezen a héten?',
    'Ki felejt el válaszolni az üzenetekre órákig?',
    'Ki kerül először 1 perces timeoutba a rulett miatt?',
    'Ki a legvalószínűbb, hogy reggelig fent marad?',
    'Ki írja a legtöbb elgépelést a chatben?'
];

const SNITCH_SECRETS = [
    '{user} épp privátban szidja a többieket, hogy milyen bénák vagytok, mint a szar. 🤫',
    '{user} ma már 4-szer nézte meg a crush-a profilját, de írni még mindig gyáva a nyomorult. 💀',
    '{user} tegnap azért nem jött fel játszani, mert bealudt, mint egy fasz. 😴',
    '{user} sunyiban nézi a chatet, de kurvára nem akar válaszolni senkinek. 👀',
    '{user} azt hiszi, hogy ő a legjobb játékos a szerveren, közben egy krumpli is jobban játszik nála. 🤡',
    '{user} már 20 perce próbál kitalálni egy jó poént, de semmi nem jön össze a fejében. 🧠❌',
    '{user} megint elfelejtette lehalkítani a mikrofont, és mindenki hallotta a háttérben a káoszt. 🎤',
    '{user} esküszik, hogy „már csak egy meccs”, aztán hajnali 4-kor még mindig ott ül. ⏰'
];

const SZOLANC_START_WORDS = ['alma', 'szerver', 'játék', 'kutya', 'macska', 'pizza', 'bicikli', 'banán', 'sárkány', 'számítógép'];

const ROASTS = [
    "Mikor Isten az észt osztotta, te valószínűleg a sor végén álltál egy lyukas vödörrel, bazdmeg. ☕",
    "Olyan vagy, mint a felhős idő: ha végre eltakarodsz, mindenkinek szebb lesz a napja. ☀️",
    "Ha az ostobaság fájna, egész nap úgy üvöltenél, mint egy beszorult disznó. 🔊",
    "A szüleidnek volt egy jó ötletük, aztán megszülettél te, és rájöttek, hogy kurvára elszúrták. 💀",
    "Ne érezd magad haszontalannak, rossz példának még mindig tökéletes vagy, te szerencsétlen. 🤡",
    "Nem tudom, milyen szar van a fejedben, de ha kinyitod a szádat, bűzlik tőle az egész szerver. 🤢",
    "Olyan lassan esik le neked a poén, hogy még az Internet Explorer is rajtad röhög, bazdmeg. 🐌",
    "Kérlek ne beszélj sokat, mert minden mondatodtól csökken a szerver átlagos IQ-ja. 📉",
    "A DNS-edben valószínűleg elfogyott a festék, mert kurvára nem sikerültél rendesen. 🧬❌",
    "Az egyetlen dolog, ami benned eredeti, az a tömény bénaság, amit nap mint nap produkálsz. 🏆",
    "Ha egy fa lenne a szerveren, te lennél a legértékesebb ág — de csak azért, hogy legyen mivel tüzet rakni. 🔥",
    "Még egy 200 forintos számológépben is több értelem van, mint az összes üzenetedben együttvéve, geci. 🧮",
    "Olyan sötét vagy, hogy melletted a fekete lyuk is éjjeli lámpának tűnik. 🌑",
    "Téged nem is kéne roastolni, az élet már úgyis elég keményen szopat nap mint nap. 🪦",
    "Amikor belépsz a voice-ba, a többiek azonnal némítják a hangszórót, csak még nem mertek szólni neked. 🔇",
    "Te vagy az élő bizonyíték arra, hogy az evolúció néha visszafelé is tud menni, te gyökér. 🐒",
    "Nem az a baj, hogy hülye vagy, hanem hogy még büszkén mutogatod is, bazdmeg. 🎪",
    "Az IQ-d olyan alacsony, hogy ha még egy kicsit esik, már ásványvíznek számítana, te fasz. 💧",
    "Tőled még a Google is visszakérdez, hogy *'biztos ezt akarod írni, te idióta?'*. 🔍",
    "Olyan unalmas vagy, hogy ha belépsz egy szobába, az emberek elkezdenek előre sírni az álmosságtól. 😴",
    "Ha az agyad egy számítógép lenne, már rég kiírta volna, hogy *'A rendszer nem található'*. 💻❌",
    "Te vagy az oka annak, hogy a samponos flakonokra rá kell írni a használati utasítást, bazdmeg. 🧴",
    "Annyira béna vagy, hogy még egy egyjátékos tutorialban is képes lennél meghalni. 🎮💀",
    "A jelenléted olyan, mint a hétfő reggel: senki nem akarja, és mindenki alig várja, hogy vége legyen. ⏰",
    "Nem tudom, ki mondta neked, hogy vicces vagy, de nagyon csúnyán átbaszott, te szerencsétlen. 🎭",
    "Ha hülyeségből áramot lehetne termelni, te egymagad ellátnád fél Magyarországot, geci. ⚡",
    "Olyan csúnyán gépelsz, hogy a billentyűzet már petíciót indított ellened. ⌨️😭",
    "A gondolataid olyan lassan haladnak, hogy még egy csiga is rád dudálna a sztrádán. 🚗💨",
    "Amikor te megszülettél, az orvos nem sírt fel — csak ránézett a szüleidre és bocsánatot kért. 🏥",
    "Ne próbálj menőnek tűnni, mert még a tükör is elfordul, ha reggel belenézel, bazdmeg. 🪞",
    "A szerverről csak azért nem lettél még kirúgva, mert valakin röhögni is kell. 😂",
    "Annyi eszed van, mint egy marék szárított kavicsnak, de legalább a kavics nem beszél baromságokat. 🪨"
];

client.on('interactionCreate', async (i) => {
    if (!i.isCommand() && !i.isButton()) return;

    try {
        if (isMaintenanceMode) {
            return i.reply({ content: '🛑 **A BOT LE VAN ÁLLÍTVA!** Jelenleg semmilyen parancs nem használható.', ephemeral: true }).catch(() => {});
        }

        // ==============================
        // SLASH PARANCSOK
        // ==============================
        if (i.isChatInputCommand()) {
            const isOwner = (i.user.id === CONFIG.FIXED_USER_ID);
            const isStaff = i.member?.roles?.cache?.has(CONFIG.STAFF_ROLE) || isOwner;
            const isMember = i.member?.roles?.cache?.has(CONFIG.MEMBER_ROLE) || isStaff;
            const allowedForMembers = ['invites', 'iq', 'meret', 'ship', 'simp', 'mostlikely', 'marry', 'divorce', 'marriage', 'rps', 'rulett', 'snitch', 'szolanc', 'bomb'];

            if (!isMember) return i.reply({ content: '❌ Nincs meg a szükséges rangod a parancsok használatához!', ephemeral: true });
            if (!allowedForMembers.includes(i.commandName) && !isStaff) return i.reply({ content: '❌ Ez a parancs kizárólag staffoknak érhető el!', ephemeral: true });

            if (['meret', 'iq', 'simp', 'snitch'].includes(i.commandName)) {
                const cooldownKey = `${i.user.id}_${i.commandName}`;
                const lastUsed = commandCooldowns.get(cooldownKey) || 0;
                const cd = 60 * 1000;
                if (Date.now() - lastUsed < cd) {
                    const remainingSec = Math.ceil((cd - (Date.now() - lastUsed)) / 1000);
                    return i.reply({ content: `⏳ Ezt a parancsot csak 1 percenként használhatod! Várj még **${remainingSec} másodpercet**.`, ephemeral: true });
                }
                commandCooldowns.set(cooldownKey, Date.now());
            }

            // 🕵️ /SNITCH
            if (i.commandName === 'snitch') {
                const members = await i.guild.members.fetch().catch(() => i.guild.members.cache);
                const nonBots = [...members.filter(m => !m.user.bot).values()];
                const picked = nonBots[Math.floor(Math.random() * nonBots.length)];
                const template = SNITCH_SECRETS[Math.floor(Math.random() * SNITCH_SECRETS.length)];
                const text = template.replace('{user}', `<@${picked.id}>`);

                const embed = new EmbedBuilder()
                    .setColor('#e67e22')
                    .setTitle('🕵️ BESÚGÓ / LEBUKTATÁS')
                    .setDescription(text);
                return i.reply({ embeds: [embed] });
            }

            // 🔤 /SZOLANC
            if (i.commandName === 'szolanc') {
                if (activeWordChains.has(i.channel.id)) {
                    const old = activeWordChains.get(i.channel.id);
                    activeWordChains.delete(i.channel.id);
                    return i.reply({ content: `🛑 **Szólánc leállítva!** Összesen **${old.count}** érvényes szó jött össze.` });
                }

                const startWord = SZOLANC_START_WORDS[Math.floor(Math.random() * SZOLANC_START_WORDS.length)];
                activeWordChains.set(i.channel.id, {
                    lastWord: startWord,
                    lastUserId: null,
                    usedWords: new Set([startWord]),
                    count: 1
                });

                const embed = new EmbedBuilder()
                    .setColor('#2ecc71')
                    .setTitle('🔤 SZÓLÁNC ELINDULT!')
                    .setDescription(`**Kezdőszó:** \`${startWord}\`\nKövetkező betű: **\`${startWord.slice(-1).toUpperCase()}\`**\n\n*Írjatok szavakat a chatbe! (A bot ✅-val jelzi a jót, ❌-el a rosszat, 🔁-lel az ismétlést, ⏳-val ha egymás után kétszer írsz.)*\n*Leállításhoz írd be újra: \`/szolanc\`*`);
                return i.reply({ embeds: [embed] });
            }

            // 💣 /BOMB
            if (i.commandName === 'bomb') {
                if (activeBombs.has(i.channel.id)) {
                    return i.reply({ content: '❌ Már ketyeg egy bomba ebben a csatornában!', ephemeral: true });
                }

                const startBombTimer = (channel, guild, msg, channelId) => {
                    return setTimeout(async () => {
                        const b = activeBombs.get(channelId);
                        if (!b) return;
                        activeBombs.delete(channelId);

                        const loserMember = await guild.members.fetch(b.holderId).catch(() => null);
                        let note = '';
                        if (loserMember) {
                            try {
                                await loserMember.timeout(60 * 1000, 'Felrobbant a kezében a bomba');
                                note = ' (1 perc timeout kiosztva! 💥)';
                            } catch {
                                note = ' (⚠️ Nem tudtam timeoutolni – a rangja a bot fölött van vagy hiányzik a jog!)';
                            }
                        }

                        const boomEmbed = new EmbedBuilder()
                            .setColor('#000000')
                            .setTitle('💥 BUMM! FELROBBANT A BOMBA!')
                            .setDescription(`**${b.passes} passz** után a bomba **<@${b.holderId}>** kezében robbant fel!${note}`);
                        await msg.edit({ content: '', embeds: [boomEmbed], components: [] }).catch(() => {});
                    }, 60 * 1000); // 1 perc
                };

                const endTime = Math.floor((Date.now() + 60 * 1000) / 1000);
                const embed = new EmbedBuilder()
                    .setColor('#e74c3c')
                    .setTitle('💣 KETYEGŐ BOMBA!')
                    .setDescription(`A bomba jelenleg **<@${i.user.id}>** kezében van!\n⏳ Felrobbanás: <t:${endTime}:R>\n\n*Nyomd meg a gombot, hogy átadd egy random tagnak, aki látja ezt a szobát!*`);

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`bomb_pass_${i.channel.id}`).setLabel('💣 Passzold tovább!').setStyle(ButtonStyle.Danger)
                );

                const msg = await i.reply({ content: `<@${i.user.id}>`, embeds: [embed], components: [row], fetchReply: true });
                const timeout = startBombTimer(i.channel, i.guild, msg, i.channel.id);

                activeBombs.set(i.channel.id, {
                    holderId: i.user.id,
                    timeout,
                    msgId: msg.id,
                    passes: 0,
                    startBombTimer
                });
                return;
            }

            // ❤️ /SHIP
            if (i.commandName === 'ship') {
                const u1 = i.options.getUser('user1');
                const u2 = i.options.getUser('user2');
                const percent = Math.floor(Math.random() * 101);
                const filled = Math.round(percent / 10);
                const bar = '🟩'.repeat(filled) + '⬜'.repeat(10 - filled);
                let comment = 'Hát... inkább maradjatok barátok. 💀';
                if (percent >= 90) comment = 'Esküvő mikor?? Azonnali `/marry`! 💍';
                else if (percent >= 70) comment = 'Nagyon erős a kémia! 🔥';
                else if (percent >= 45) comment = 'Van benne potenciál, csak akarni kell. 😉';
                else if (percent >= 20) comment = 'Kicsit döcögős, de nem lehetetlen. 😬';

                const embed = new EmbedBuilder()
                    .setColor('#ff4d88')
                    .setTitle('💘 SZERELEM-MÉRŐ (SHIP)')
                    .setDescription(`**${u1.username}** ❤️ **${u2.username}**\n\n${bar} **${percent}%**\n\n*${comment}*`);
                return i.reply({ embeds: [embed] });
            }

            // 🥺 /SIMP
            if (i.commandName === 'simp') {
                const target = i.options.getUser('user') || i.user;
                const percent = Math.floor(Math.random() * 101);
                const filled = Math.round(percent / 10);
                const bar = '🟥'.repeat(filled) + '⬜'.repeat(10 - filled);
                let comment = 'Jégkirály, egyáltalán nem simp! 😎';
                if (percent >= 90) comment = 'Menthetetlen... már utalja a fél fizetését! 💸😭';
                else if (percent >= 70) comment = 'Elég komoly simp gyanú! 🚨';
                else if (percent >= 45) comment = 'Néha elcsábul, de még kezelhető. 😅';
                else if (percent >= 20) comment = 'Csak minimálisan, észre sem venni. 😌';

                const embed = new EmbedBuilder()
                    .setColor('#ff3366')
                    .setTitle('🥺 SIMP-MÉRŐ')
                    .setDescription(`<@${target.id}> simp-szintje:\n\n${bar} **${percent}%**\n\n*${comment}*`);
                return i.reply({ embeds: [embed] });
            }

            // 🤔 /MOSTLIKELY
            if (i.commandName === 'mostlikely') {
                const q = MOST_LIKELY_QUESTIONS[Math.floor(Math.random() * MOST_LIKELY_QUESTIONS.length)];
                const embed = new EmbedBuilder()
                    .setColor('#f1c40f')
                    .setTitle('🤔 KI A LEGVALÓSZÍNŰBB...')
                    .setDescription(`**${q}**\n\n*Válaszoljatok / pingeljétek be a chatben azt, akire szerintetek leginkább igaz!* 👇`);
                return i.reply({ embeds: [embed] });
            }

            // 💍 /MARRY
            if (i.commandName === 'marry') {
                const target = i.options.getUser('user');
                if (target.bot || target.id === i.user.id) {
                    return i.reply({ content: '❌ Magaddal vagy bottal nem házasodhatsz össze!', ephemeral: true });
                }

                const existingAuthor = await Marriage.findOne({ guildId: i.guild.id, $or: [{ user1: i.user.id }, { user2: i.user.id }] });
                if (existingAuthor) return i.reply({ content: '❌ Már házas vagy! Előbb válj el a `/divorce` paranccsal.', ephemeral: true });

                const existingTarget = await Marriage.findOne({ guildId: i.guild.id, $or: [{ user1: target.id }, { user2: target.id }] });
                if (existingTarget) return i.reply({ content: `❌ **${target.username}** már házas!`, ephemeral: true });

                const propId = `marry_${i.user.id}_${target.id}_${Date.now()}`;
                pendingMarriages.set(propId, { proposerId: i.user.id, targetId: target.id });

                const embed = new EmbedBuilder()
                    .setColor('#ff66cc')
                    .setTitle('💍 HÁZASSÁGI AJÁNLAT!')
                    .setDescription(`<@${i.user.id}> térdre ereszkedett és megkérte <@${target.id}> kezét!\n\n*Elfogadod az ajánlatot?*`);

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`marry_yes_${propId}`).setLabel('💍 IGEN!').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId(`marry_no_${propId}`).setLabel('💔 Nem...').setStyle(ButtonStyle.Danger)
                );

                return i.reply({ content: `<@${target.id}>`, embeds: [embed], components: [row] });
            }

            // 💔 /DIVORCE
            if (i.commandName === 'divorce') {
                const m = await Marriage.findOne({ guildId: i.guild.id, $or: [{ user1: i.user.id }, { user2: i.user.id }] });
                if (!m) return i.reply({ content: '❌ Nem is vagy házas!', ephemeral: true });

                const partnerId = m.user1 === i.user.id ? m.user2 : m.user1;
                await Marriage.deleteOne({ _id: m._id });
                return i.reply({ content: `💔 <@${i.user.id}> elvált <@${partnerId}>-tól/től... Szomorú nap a szerveren.` });
            }

            // 💒 /MARRIAGE
            if (i.commandName === 'marriage') {
                const target = i.options.getUser('user') || i.user;
                const m = await Marriage.findOne({ guildId: i.guild.id, $or: [{ user1: target.id }, { user2: target.id }] });
                if (!m) return i.reply({ content: `💔 **${target.username}** jelenleg egyedülálló.` });

                const partnerId = m.user1 === target.id ? m.user2 : m.user1;
                const dateStr = `<t:${Math.floor(m.marriedAt / 1000)}:D>`;
                return i.reply({ content: `💍 **${target.username}** házastársa: <@${partnerId}> (Házasságkötés: ${dateStr})` });
            }

            // ✂️ /RPS (Kő-Papír-Olló)
            if (i.commandName === 'rps') {
                const target = i.options.getUser('user');
                if (target.bot || target.id === i.user.id) {
                    return i.reply({ content: '❌ Magaddal vagy bottal nem játszhatsz!', ephemeral: true });
                }

                const gameId = `rps_${i.user.id}_${target.id}_${Date.now()}`;
                activeRps.set(gameId, { p1: i.user.id, p2: target.id, c1: null, c2: null });

                const embed = new EmbedBuilder()
                    .setColor('#3498db')
                    .setTitle('✊✋✌️ KŐ - PAPÍR - OLLÓ')
                    .setDescription(`<@${i.user.id}> kihívta <@${target.id}>-t!\n\n*Mindketten válasszatok egyet az alábbi gombokból! (A választásod titkos, amíg mindketten nem nyomtok.)*`);

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`rps_rock_${gameId}`).setLabel('✊ Kő').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId(`rps_paper_${gameId}`).setLabel('✋ Papír').setStyle(ButtonStyle.Primary),
                    new ButtonBuilder().setCustomId(`rps_scissors_${gameId}`).setLabel('✌️ Olló').setStyle(ButtonStyle.Primary)
                );

                return i.reply({ content: `<@${target.id}>`, embeds: [embed], components: [row] });
            }

            // 🔫 /RULETT (Többjátékos Orosz Rulett - 1 perc timeout)
            if (i.commandName === 'rulett') {
                const gameId = `rr_${Date.now()}`;
                const game = { hostId: i.user.id, players: [i.user.id], started: false };
                activeRoulette.set(gameId, game);

                const embed = new EmbedBuilder()
                    .setColor('#2c3e50')
                    .setTitle('🔫 TÖBBJÁTÉKOS OROSZ RULETT')
                    .setDescription(`**Indította:** <@${i.user.id}>\n**Szabály:** Aki rálép a golyóra, **1 perc timeoutot** kap!\n\n**Beszállt játékosok (1):**\n<@${i.user.id}>`);

                const row = new ActionRowBuilder().addComponents(
                    new ButtonBuilder().setCustomId(`rr_join_${gameId}`).setLabel('➕ Beszállok').setStyle(ButtonStyle.Success),
                    new ButtonBuilder().setCustomId(`rr_start_${gameId}`).setLabel('🔫 Indítás (Ravasz meghúzása)').setStyle(ButtonStyle.Danger)
                );

                return i.reply({ embeds: [embed], components: [row] });
            }

            // 🧠 /IQ & 🍆 /MERET
            if (i.commandName === 'iq') {
                const target = i.options.getUser('user') || i.user;
                const iqVal = Math.floor(Math.random() * 251) - 50;
                let comment = iqVal < 0 ? "Néha elfelejt levegőt venni. 🧠❌" : (iqVal < 50 ? "A gombalevest is villával eszi. 🥣" : (iqVal < 100 ? "Nem a legélesebb kés a fiókban. 🗡️" : "Smart koponya! 💡"));
                return i.reply({ content: `🧠 **<@${target.id}>** IQ teszt eredménye: **${iqVal} IQ**\n*Értékelés:* ${comment}` });
            }
            if (i.commandName === 'meret') {
                const target = i.options.getUser('user') || i.user;
                const sizeNum = Math.floor(Math.random() * 30) + 1;
                return i.reply({ content: `🍆 **<@${target.id}>** mérete: **8${'='.repeat(sizeNum)}D** (${sizeNum} cm)` });
            }

            // Admin troll parancsok
            if (i.commandName === 'fakeban') {
                const user = i.options.getUser('user');
                const reason = i.options.getString('reason') || 'Nincs megadva';
                const banEmbed = new EmbedBuilder().setColor('#ff0000').setTitle('🔨 Tag Kitiltva!').setDescription(`**Felhasználó:** <@${user.id}>\n**Indok:** ${reason}\n**Moderátor:** Adminisztráció`);
                await i.reply({ embeds: [banEmbed] });
                setTimeout(() => i.editReply({ embeds: [new EmbedBuilder().setColor('#ffaa00').setTitle('🤡 CSAK VICCELTEM!').setDescription(`**<@${user.id}>** nem lett kitiltva, maradhatsz! 🎉`)] }).catch(() => {}), 3000);
            } else if (i.commandName === 'nitro') {
                const embed = new EmbedBuilder().setColor('#5865F2').setTitle('🎁 Discord Nitro Gift!').setDescription('Nyertél 1 hónap Discord Nitro-t! Kattints az alábbi gombra az átvételhez!').setThumbnail('https://i.imgur.com/264293f.png');
                const btn = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('claim_fake_nitro').setLabel('🎁 Claim Nitro').setStyle(ButtonStyle.Success));
                return i.reply({ embeds: [embed], components: [btn] });
            } else if (i.commandName === 'mock') {
                const mocked = i.options.getString('text').split('').map((c, idx) => idx % 2 === 0 ? c.toLowerCase() : c.toUpperCase()).join('');
                return i.reply({ content: `${mocked} 🤡` });
            } else if (i.commandName === 'roast') {
                const target = i.options.getUser('user');
                return i.reply({ content: `🔥 **<@${target.id}>**: ${ROASTS[Math.floor(Math.random() * ROASTS.length)]}` });
            } else if (i.commandName === 'rate') {
                const rating = Math.floor(Math.random() * 10) + 1;
                return i.reply({ content: `⭐ Értékelés: **"${i.options.getString('thing')}"**\n📊 Eredmény: **${rating}/10**` });
            }

            if (i.commandName === 'invites') {
                const user = i.options.getUser('user') || i.user;
                const data = await Invite.findOne({ guildId: i.guild.id, userId: user.id });
                return i.reply({ content: `📩 **${user.username}** eddig **${data ? data.invites : 0}** embert hívott meg!` });
            }

            if (i.commandName === 'ticket') {
                const sub = i.options.getSubcommand();
                if (sub === 'setup') {
                    const embed = new EmbedBuilder().setColor('#00f2fe').setTitle('🎫 Ticket Nyitása').setDescription('Kattints az alábbi gombra privát csatorna nyitásához!');
                    const btn = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('open_ticket').setLabel('📩 Ticket Nyitása').setStyle(ButtonStyle.Primary));
                    await i.channel.send({ embeds: [embed], components: [btn] });
                    return i.reply({ content: '✅ Panel elkészült!', ephemeral: true });
                }
                if (['sorsolas', 'partner', 'sima'].includes(sub)) {
                    try {
                        const res = await moveTicketCategory(i.channel, i.guild, sub);
                        return i.reply({ content: `✅ Ticket áthelyezve ide: **${res.categoryName}**!`, ephemeral: true });
                    } catch (err) { return i.reply({ content: `❌ Hiba történt!`, ephemeral: true }); }
                }
            }

            if (i.commandName === 'giveaway') {
                const sub = i.options.getSubcommand();
                if (sub === 'start') {
                    const durMs = ms(i.options.getString('duration'));
                    if (!durMs) return i.reply({ content: '❌ Érvénytelen idő!', ephemeral: true });
                    const prize = i.options.getString('prize');
                    const winners = i.options.getInteger('winners');
                    const bonus = i.options.getInteger('booster_bonus') || 0;
                    const endTime = Math.floor((Date.now() + durMs) / 1000);

                    const embed = new EmbedBuilder().setColor('#00f2fe').setTitle('🎁 Nyereményjáték 🎁').setDescription('Reagálj a 🎉 emojival!').addFields({ name: 'Nyeremény', value: prize }, { name: 'Nyertesek', value: `${winners}`, inline: true }, { name: 'Indította', value: `<@${i.user.id}>`, inline: true }, { name: 'Lejárat', value: `<t:${endTime}:f>` });
                    if (bonus > 0) embed.addFields({ name: '💎 Booster Bónusz', value: `+${bonus}% esély` });

                    const msg = await i.reply({ embeds: [embed], fetchReply: true });
                    await msg.react('🎉');

                    const newGw = new Giveaway({ messageId: msg.id, channelId: i.channelId, guildId: i.guildId, endTime: Date.now() + durMs, prize, winnerCount: winners, boosterBonus: bonus });
                    await newGw.save();
                    setTimeout(() => endGiveaway(newGw), durMs);
                } else if (sub === 'reroll') {
                    const msgId = i.options.getString('message_id');
                    const count = i.options.getInteger('winners') || 1;
                    const gwData = await Giveaway.findOne({ messageId: msgId });
                    if (!gwData) return i.reply({ content: '❌ Nem található!', ephemeral: true });

                    const ch = i.guild.channels.cache.get(gwData.channelId);
                    const msg = await ch?.messages.fetch(gwData.messageId).catch(() => null);
                    const reaction = msg?.reactions.cache.get('🎉');
                    let validUsers = [];
                    if (reaction) {
                        let lastId;
                        while (true) {
                            const fetched = await reaction.users.fetch({ limit: 100, after: lastId });
                            if (!fetched.size) break;
                            validUsers.push(...fetched.filter(u => !u.bot).map(u => u.id));
                            lastId = fetched.last().id;
                            if (fetched.size < 100) break;
                        }
                    }
                    if (!validUsers.length) return i.reply({ content: '❌ Nincs érvényes jelentkező!', ephemeral: true });

                    const members = await i.guild.members.fetch({ user: validUsers }).catch(() => new Map());
                    const participants = validUsers.map(uId => ({ id: uId, weight: members.get(uId)?.premiumSince ? 100 + gwData.boosterBonus : 100 }));
                    const winners = drawWinners(participants, count);
                    const mentions = winners.map(id => `<@${id}>`).join(' ');

                    await ch.send(`🎲 **Újrasorsolás (${winners.length} új nyertes)!** Nyeremény: **${gwData.prize}**!\n\n${mentions}`);
                    return i.reply({ content: `✅ Kisorsolva ${winners.length} új nyertes!`, ephemeral: true });
                } else if (sub === 'end') {
                    const msgId = i.options.getString('message_id');
                    const gwData = await Giveaway.findOne({ messageId: msgId });
                    if (!gwData) return i.reply({ content: '❌ Nem található!', ephemeral: true });
                    gwData.ended = false;
                    await endGiveaway(gwData);
                    return i.reply({ content: '✅ Lezárva és kisorsolva!', ephemeral: true });
                }
            }
        }

        // ==============================
        // GOMBOK
        // ==============================
        if (i.isButton()) {
            // 💣 Bomba továbbpasszolás (CSAK azoknak, akik látják a szobát)
            if (i.customId.startsWith('bomb_pass_')) {
                const channelId = i.customId.replace('bomb_pass_', '');
                const bomb = activeBombs.get(channelId);
                if (!bomb) return i.reply({ content: '❌ Ez a bomba már felrobbant!', ephemeral: true });

                if (i.user.id !== bomb.holderId) {
                    return i.reply({ content: `❌ Most nem nálad van a bomba! (<@${bomb.holderId}> kezében ketyeg.)`, ephemeral: true });
                }

                // Másik random nem-bot tag kiválasztása, aki belát az adott csatornába
                const members = await i.guild.members.fetch().catch(() => i.guild.members.cache);
                const candidates = [...members.filter(m =>
                    !m.user.bot &&
                    m.id !== bomb.holderId &&
                    i.channel.permissionsFor(m)?.has(PermissionFlagsBits.ViewChannel)
                ).values()];

                if (!candidates.length) {
                    return i.reply({ content: '❌ Nincs más tag, aki látja ezt a szobát, így nem tudod továbbpasszolni!', ephemeral: true });
                }

                const nextMember = candidates[Math.floor(Math.random() * candidates.length)];

                // Régi 1 perces időzítő törlése, új indítása
                clearTimeout(bomb.timeout);
                bomb.holderId = nextMember.id;
                bomb.passes += 1;
                bomb.timeout = bomb.startBombTimer(i.channel, i.guild, i.message, channelId);

                const endTime = Math.floor((Date.now() + 60 * 1000) / 1000);
                const embed = new EmbedBuilder()
                    .setColor('#e74c3c')
                    .setTitle('💣 KETYEGŐ BOMBA!')
                    .setDescription(`**${bomb.passes}. passz!** <@${i.user.id}> továbbdobta a bombát!\n\nA bomba most **<@${nextMember.id}>** kezében ketyeg!\n⏳ Hátralévő idő: <t:${endTime}:R>\n\n*Nyomd meg a gombot 1 percen belül, hogy továbbadd!*`);

                return i.update({ content: `<@${nextMember.id}>`, embeds: [embed] });
            }

            // 💍 Házasság gombok
            if (i.customId.startsWith('marry_yes_') || i.customId.startsWith('marry_no_')) {
                const isYes = i.customId.startsWith('marry_yes_');
                const propId = i.customId.replace('marry_yes_', '').replace('marry_no_', '');
                const prop = pendingMarriages.get(propId);
                if (!prop) return i.reply({ content: '❌ Ez az ajánlat már lejárt!', ephemeral: true });
                if (i.user.id !== prop.targetId) return i.reply({ content: '❌ Nem neked szólt a lánykérés!', ephemeral: true });

                pendingMarriages.delete(propId);
                if (!isYes) {
                    return i.update({ content: `💔 <@${prop.targetId}> visszautasította <@${prop.proposerId}> házassági ajánlatát...`, embeds: [], components: [] });
                }

                await new Marriage({ guildId: i.guild.id, user1: prop.proposerId, user2: prop.targetId }).save();
                const embed = new EmbedBuilder()
                    .setColor('#00ff88')
                    .setTitle('🎉 GRATULÁLUNK! ÖSSZEHÁZASODTAK!')
                    .setDescription(`💍 <@${prop.proposerId}> és <@${prop.targetId}> mától hivatalosan is házastársak! ❤️`);
                return i.update({ content: '', embeds: [embed], components: [] });
            }

            // ✊✋✌️ Kő-Papír-Olló gombok
            if (i.customId.startsWith('rps_')) {
                const [, choice, ...rest] = i.customId.split('_');
                const gameId = rest.join('_');
                const game = activeRps.get(gameId);
                if (!game) return i.reply({ content: '❌ Ez a játék már véget ért!', ephemeral: true });
                if (i.user.id !== game.p1 && i.user.id !== game.p2) {
                    return i.reply({ content: '❌ Nem te vagy ebben a párbajban!', ephemeral: true });
                }

                if (i.user.id === game.p1) {
                    if (game.c1) return i.reply({ content: 'Már választottál!', ephemeral: true });
                    game.c1 = choice;
                } else {
                    if (game.c2) return i.reply({ content: 'Már választottál!', ephemeral: true });
                    game.c2 = choice;
                }

                const emojiMap = { rock: '✊ Kő', paper: '✋ Papír', scissors: '✌️ Olló' };
                if (!game.c1 || !game.c2) {
                    return i.reply({ content: `✅ Választásod rögzítve (${emojiMap[choice]})! Várunk a másik játékosra.`, ephemeral: true });
                }

                activeRps.delete(gameId);
                let resultText = '🤝 **Döntetlen!**';
                if (game.c1 !== game.c2) {
                    const p1Wins =
                        (game.c1 === 'rock' && game.c2 === 'scissors') ||
                        (game.c1 === 'paper' && game.c2 === 'rock') ||
                        (game.c1 === 'scissors' && game.c2 === 'paper');
                    resultText = p1Wins ? `🏆 **<@${game.p1}> nyert!**` : `🏆 **<@${game.p2}> nyert!**`;
                }

                const resEmbed = new EmbedBuilder()
                    .setColor('#2ecc71')
                    .setTitle('✊✋✌️ KŐ - PAPÍR - OLLÓ EREDMÉNY')
                    .setDescription(`<@${game.p1}>: **${emojiMap[game.c1]}**\n<@${game.p2}>: **${emojiMap[game.c2]}**\n\n${resultText}`);

                return i.update({ content: '', embeds: [resEmbed], components: [] });
            }

            // 🔫 Többjátékos Orosz Rulett gombok
            if (i.customId.startsWith('rr_join_') || i.customId.startsWith('rr_start_')) {
                const isJoin = i.customId.startsWith('rr_join_');
                const gameId = i.customId.replace('rr_join_', '').replace('rr_start_', '');
                const game = activeRoulette.get(gameId);
                if (!game) return i.reply({ content: '❌ Ez a rulett kör már véget ért!', ephemeral: true });

                if (isJoin) {
                    if (game.players.includes(i.user.id)) return i.reply({ content: 'Már bent vagy ebben a körben!', ephemeral: true });
                    game.players.push(i.user.id);
                    const list = game.players.map(id => `<@${id}>`).join('\n');
                    const embed = new EmbedBuilder()
                        .setColor('#2c3e50')
                        .setTitle('🔫 TÖBBJÁTÉKOS OROSZ RULETT')
                        .setDescription(`**Indította:** <@${game.hostId}>\n**Szabály:** Aki rálép a golyóra, **1 perc timeoutot** kap!\n\n**Beszállt játékosok (${game.players.length}):**\n${list}`);
                    return i.update({ embeds: [embed] });
                } else {
                    if (i.user.id !== game.hostId) {
                        return i.reply({ content: '❌ Csak az indító húzhatja meg a ravaszt!', ephemeral: true });
                    }
                    activeRoulette.delete(gameId);

                    const loserId = game.players[Math.floor(Math.random() * game.players.length)];
                    const loserMember = await i.guild.members.fetch(loserId).catch(() => null);
                    let timeoutNote = '';

                    if (loserMember) {
                        try {
                            await loserMember.timeout(60 * 1000, 'Orosz rulett vesztes');
                            timeoutNote = ' (1 perc timeout kiosztva! 🪦)';
                        } catch (err) {
                            timeoutNote = ' (⚠️ Nem tudtam timeoutolni — a rangja a bot fölött van vagy hiányzik a jog!)';
                        }
                    }

                    const embed = new EmbedBuilder()
                        .setColor('#e74c3c')
                        .setTitle('💥 BANG! ELDÖRDÜLT A FEGYVER!')
                        .setDescription(`**Résztvevők:** ${game.players.length} fő\n\n💀 **A golyót kapta:** <@${loserId}>${timeoutNote}`);
                    return i.update({ embeds: [embed], components: [] });
                }
            }

            if (i.customId === 'claim_fake_nitro') return i.reply({ content: `🎉 **<@${i.user.id}>** bedőlt a kamu Nitrónak! 🤡` });

            if (i.customId === 'open_ticket') {
                const name = `ticket-${i.user.username}`;
                if (i.guild.channels.cache.find(c => c.name === name.toLowerCase())) return i.reply({ content: `❌ Már van nyitott ticketed!`, ephemeral: true });

                const ch = await i.guild.channels.create({
                    name, type: ChannelType.GuildText, parent: CONFIG.DEFAULT_PARENT,
                    permissionOverwrites: [
                        { id: i.guild.id, deny: [PermissionFlagsBits.ViewChannel] },
                        { id: i.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] },
                        { id: client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ManageChannels] }
                    ]
                });
                const embed = new EmbedBuilder().setColor('#00f2fe').setTitle('🎫 Új Ticket').setDescription(`Üdv, <@${i.user.id}>!\nKérjük írd le miben segíthetünk.`);
                const btn = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('close_ticket').setLabel('🔒 Lezárás').setStyle(ButtonStyle.Danger));
                await ch.send({ content: `<@${i.user.id}>`, embeds: [embed], components: [btn] });
                return i.reply({ content: `✅ Ticket nyitva: <#${ch.id}>`, ephemeral: true });
            }

            if (i.customId === 'close_ticket') {
                const isOwner = (i.user.id === CONFIG.FIXED_USER_ID);
                if (!i.member?.roles?.cache?.has(CONFIG.STAFF_ROLE) && !isOwner) return i.reply({ content: '❌ Nincs jogod!', ephemeral: true });
                await i.reply({ content: '🔒 Ticket lezárása...' });
                try {
                    const msgs = await i.channel.messages.fetch({ limit: 100 });
                    let text = `TICKET LEIRAT - ${i.channel.name}\n\n`;
                    msgs.reverse().forEach(m => text += `[${new Date(m.createdTimestamp).toLocaleString('hu-HU')}] ${m.author.tag}: ${m.content}\n`);
                    const file = new AttachmentBuilder(Buffer.from(text, 'utf-8'), { name: `${i.channel.name}-transcript.txt` });
                    let logCh = i.guild.channels.cache.find(c => c.name === 'ticket-logok') || await i.guild.channels.create({ name: 'ticket-logok', type: ChannelType.GuildText });
                    await logCh.send({ embeds: [new EmbedBuilder().setTitle('📝 Ticket Lezárva').setColor('#e74c3c').addFields({ name: 'Neve', value: i.channel.name }, { name: 'Lezárta', value: i.user.tag })], files: [file] });
                    setTimeout(() => i.channel.delete().catch(() => {}), 3000);
                } catch (e) { i.editReply({ content: '❌ Hiba történt!' }); }
            }
        }
    } catch (err) {
        console.error('Hiba az interakció során:', err);
        if (!i.replied && !i.deferred) {
            await i.reply({ content: '❌ Hiba történt a parancs feldolgozása közben!', ephemeral: true }).catch(() => {});
        }
    }
});

client.login(process.env.TOKEN);
