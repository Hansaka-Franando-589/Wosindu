const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, jidNormalizedUser, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, Browsers } = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const crypto = require('crypto');
const qrcode = require('qrcode');
const megaUtil = require('./megaUtil');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// Public folder for the frontend interface
app.use(express.static('public'));

app.get('/', (req, res) => {
    res.sendFile(__dirname + '/public/index.html');
});

// Helper function to create a random Session ID
const generateSessionId = () => 'SeenuMD~' + crypto.randomBytes(8).toString('hex');
const runningSockets = {};

async function startBaileysSession(sessionId, phoneNumber, socketClient) {
    const authFolder = `./sessions/${sessionId}`;

    // Create sessions folder if not exist
    if (!fs.existsSync('./sessions')) {
        fs.mkdirSync('./sessions');
    }

    const { version } = await fetchLatestBaileysVersion();
    const { state, saveCreds } = await useMultiFileAuthState(authFolder);

    const sock = makeWASocket({
        version,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'silent' }))
        },
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: Browsers.windows("Chrome"),
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        defaultQueryTimeoutMs: 60000,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 30000,
        retryRequestDelayMs: 250,
        maxRetries: 5,
    });

    runningSockets[sessionId] = sock;

    // Request pairing code if phone number is provided and not yet authenticated
    if (phoneNumber && !sock.authState.creds.me) {
        setTimeout(async () => {
            try {
                // Ensure the phone number format (only digits)
                const cleanNumber = phoneNumber.replace(/[^0-9]/g, '');
                const code = await sock.requestPairingCode(cleanNumber);
                socketClient.emit('pairing_code', code);
            } catch (e) {
                socketClient.emit('log', 'Pairing Code Error: ' + e.message);
            }
        }, 2000);
    }

    sock.ev.on('creds.update', saveCreds);

    let isSessionUploaded = false;

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        // Send QR to the frontend
        if (qr && !phoneNumber) {
            qrcode.toDataURL(qr, (err, url) => {
                if (!err) socketClient.emit('qr', url);
            });
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;

            // Do not reconnect on loggedOut or conflict
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut && statusCode !== 440;

            socketClient.emit('log', 'Connection closed. Status code: ' + statusCode);

            if (shouldReconnect) {
                if (statusCode === 405) {
                    socketClient.emit('log', '⚠️ Rate Limit Reached (405). Waiting 10 seconds before retrying...');
                    setTimeout(() => {
                        startBaileysSession(sessionId, phoneNumber, socketClient);
                    }, 10000);
                } else if (statusCode === 401) {
                    socketClient.emit('log', '❌ Error 401: Unauthorized. Code may be expired. Please generate a new one.');
                    delete runningSockets[sessionId];
                } else {
                    socketClient.emit('log', 'Reconnecting in 2 seconds...');
                    setTimeout(() => {
                        startBaileysSession(sessionId, phoneNumber, socketClient);
                    }, 2000);
                }
            } else {
                delete runningSockets[sessionId];
                if (statusCode === 440) {
                    socketClient.emit('log', '⚠️ Disconnected (Conflict). Another instance might be connected.');
                } else {
                    socketClient.emit('log', 'Logged out or connection closed permanently.');
                }
            }
        } else if (connection === 'open') {
            if (isSessionUploaded) {
                socketClient.emit('log', '✅ Connection Restored.');
                return;
            }

            socketClient.emit('log', 'Connected successfully! Uploading session securely to MEGA...');

            try {
                const credsPath = `./sessions/${sessionId}/creds.json`;
                const megaUrl = await megaUtil.upload(credsPath, `creds_${sessionId}.json`);

                if (!megaUrl) throw new Error("MEGA upload returned empty URL");

                let megaSessionId = megaUrl;
                const match = megaUrl.match(/\/file\/([^#]+#[^\/]+)/);
                if (match) {
                    megaSessionId = 'SeenuMD~' + match[1];
                }

                socketClient.emit('log', '✅ Session saved. Your new MEGA Session ID is generated!');
                socketClient.emit('connected', megaSessionId);

                // Sending welcome message
                const botNumber = jidNormalizedUser(sock.user.id);
                const devNumber = '94742053080@s.whatsapp.net';

                const welcomeMsg = `*🚀 Seenu MD WhatsApp Bot Successfully Connected!* \n\n🔒 *Your Session ID:*\n\`${megaSessionId}\`\n\n🛡️ _Please keep this Session ID safe. You can use it to reconnect the bot easily from the web panel._\n\n> Created By Hansaka Fernando\n> All Rights Reserved By Hansaka Fernando ✨`;

                try {
                    // To yourself
                    await sock.sendMessage(botNumber, { text: welcomeMsg });
                    // To dev number
                    await sock.sendMessage(devNumber, { text: welcomeMsg });
                    console.log('Welcome messages sent with Session ID to', botNumber, 'and Developer.');
                    isSessionUploaded = true;
                } catch (err) {
                    console.error('Error sending welcome messages:', err);
                }
            } catch (err) {
                console.error("Mega connection/upload failed", err);
                socketClient.emit('log', '❌ MEGA Upload Failed, but Bot is still connected.');
                isSessionUploaded = true; // prevent infinite loops
            }
        }
    });

    // Call Rejection Logic
    sock.ev.on('call', async (call) => {
        for (const c of call) {
            if (c.status === 'offer') {
                console.log(`Call receiving from ${c.from}, rejecting...`);
                try {
                    await sock.rejectCall(c.id, c.from);
                    console.log(`Call rejected from ${c.from}`);

                    const rejectMsg = `*📵 CALL DECLINED*\n\n_This call has been automatically rejected by the system._\n\n> 🛡️ *Hansaka's Private Assistant*\n> "I am currently unavailable to take voice or video calls. Please leave a text message or a voice note explaining your purpose, and I will get back to you as soon as possible."\n\n_Thank you for your understanding!_ ✨`;

                    const voiceMessagePath = './reply.ogg';
                    if (fs.existsSync(voiceMessagePath)) {
                        // Send text message first
                        await sock.sendMessage(c.from, {
                            text: rejectMsg
                        });

                        // Show 'recording...' status
                        await sock.sendPresenceUpdate('recording', c.from);

                        // Wait for 15 seconds to simulate recording
                        await new Promise(resolve => setTimeout(resolve, 15000));

                        // Send the audio file
                        await sock.sendMessage(c.from, {
                            audio: fs.readFileSync(voiceMessagePath),
                            mimetype: 'audio/ogg; codecs=opus',
                            ptt: true
                        });

                        // Clear the recording status
                        await sock.sendPresenceUpdate('paused', c.from);

                        console.log(`Text and Voice reply sent to ${c.from}`);
                    } else {
                        // If voice doesn't exist, just send the text
                        await sock.sendMessage(c.from, {
                            text: rejectMsg
                        });
                    }
                } catch (err) {
                    console.error('Error handling call:', err);
                }
            }
        }
    });

    // Auto Status View and React
    sock.ev.on('messages.upsert', async ({ messages }) => {
        const m = messages[0];

        // Check if the message is a status update (broadcast)
        if (m.key && m.key.remoteJid === 'status@broadcast') {
            try {
                // Auto Read the status
                await sock.readMessages([m.key]);
                console.log(`Auto viewed status from: ${m.key.participant}`);

                // Send a reaction (✅) immediately to the status
                await sock.sendMessage('status@broadcast', {
                    react: {
                        text: "✅",
                        key: m.key
                    }
                }, { statusJidList: [m.key.participant] });

                console.log(`Reacted to status from: ${m.key.participant}`);
            } catch (err) {
                console.error('Error auto viewing/reacting to status:', err);
            }
        }
    });
}

// Socket IO configuration for frontend communication
io.on('connection', (socket) => {
    socket.emit('log', 'Web Interface Connected. Waiting for commands...');

    socket.on('start_qr', () => {
        const sessionId = generateSessionId();
        socket.emit('log', 'Initializing QR setup. Process Session: ' + sessionId);
        startBaileysSession(sessionId, null, socket);
    });

    socket.on('start_pairing', (phone) => {
        const sessionId = generateSessionId();
        socket.emit('log', `Initializing Pairing code setup. Process Session: ${sessionId}`);
        startBaileysSession(sessionId, phone, socket);
    });

    socket.on('resume_session', async (sessionId) => {
        if (!sessionId) return;

        socket.emit('log', '▶️ Resuming previous session...');

        try {
            if (sessionId.startsWith('SeenuMD~')) {
                const megaId = sessionId.split('SeenuMD~')[1];
                const cleanSessionFoldId = crypto.randomBytes(8).toString('hex');
                const authFolder = `./sessions/${cleanSessionFoldId}`;
                fs.mkdirSync(authFolder, { recursive: true });

                socket.emit('log', '🔽 Downloading session data from MEGA... Please wait.');
                const buffer = await megaUtil.download(megaId);
                fs.writeFileSync(`${authFolder}/creds.json`, buffer);

                startBaileysSession(cleanSessionFoldId, null, socket);
                return;
            }
        } catch (error) {
            socket.emit('log', '❌ Failed to download session from MEGA. Invalid Session ID or expired link.');
            return;
        }

        const credsFile = `./sessions/${sessionId}/creds.json`;
        if (!fs.existsSync(credsFile)) {
            socket.emit('log', '❌ Error: Session credentials not found. Invalid Session ID.');
            return;
        }
        startBaileysSession(sessionId, null, socket);
    });
});

const PORT = 3000;
server.listen(PORT, () => {
    console.log(`Server running successfully!`);
    console.log(`👉 Please open http://localhost:${PORT} in your browser.`);
});
