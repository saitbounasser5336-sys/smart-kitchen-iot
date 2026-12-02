// Chargement des variables d'environnement depuis le fichier .env
require('dotenv').config();

const express = require('express');
const http = require('http');
const cors = require('cors');
const WebSocket = require('ws');
const mqtt = require('mqtt');
const mysql = require('mysql2/promise');

const PORT = process.env.PORT || 3001;

// ---------- Configuration du broker MQTT EMQX Cloud (MQTTS) ----------
const MQTT_URL = process.env.MQTT_URL || 'mqtts://eaa0fd2e.ala.eu-central-1.emqxsl.com:8883';
const MQTT_USERNAME = process.env.MQTT_USERNAME || '';
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || '';

// ---------- Configuration de la base de données MySQL ----------
const DB_CONFIG = {
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'smart_kitchen',
};

// ---------- Liste des topics MQTT publiés par l'ESP32 ----------
const TOPICS = [
  'smartCuisine/capteurs/temperature',
  'smartCuisine/capteurs/gaz',
  'smartCuisine/capteurs/luminosite',
  'smartCuisine/capteurs/presence',
  'smartCuisine/flamme',
  'smartCuisine/fenetre',
  'smartCuisine/eclairage',
  'smartCuisine/porteFrigo',
  'smartCuisine/notification',
];

let dbPool;

// État courant du système partagé avec le tableau de bord
let state = {
  gaz: null,
  temperature: null,
  flamme: 0,
  presence: 0,
  luminosite: null,
  porte_frigo: 0,
  lumiere: 0,
  fenetre: 0,
  urgence: false,
};

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Diffuse un événement JSON à tous les clients WebSocket connectés
function broadcastWS(payload) {
  const raw = JSON.stringify(payload);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(raw);
    }
  });
}

// Diffuse l'état complet des capteurs et actionneurs en temps réel
function broadcastTelemetry() {
  broadcastWS({
    event: 'telemetry',
    data: { ...state, created_at: new Date().toISOString() },
  });
}

// Initialise le pool de connexions MySQL et vérifie la connexion
async function initDB() {
  dbPool = await mysql.createPool(DB_CONFIG);
  const conn = await dbPool.getConnection();
  conn.release();
  console.log('Connecté avec succès à la base de données MySQL !');
}

// Enregistre un relevé dans la table kitchen_logs
async function saveLog() {
  if (!dbPool) return;
  try {
    await dbPool.execute(
      `INSERT INTO kitchen_logs
       (temperature, gas_level, flame_status, door_status, light_status, window_status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        state.temperature,
        state.gaz,
        state.flamme,
        state.porte_frigo,
        state.lumiere,
        state.fenetre,
      ]
    );
  } catch (err) {
    console.error('Erreur insertion MySQL (kitchen_logs) :', err.message);
  }
}

// Enregistre l'état détaillé et le statut global dans sensor_logs
async function saveSensorLog() {
  if (!dbPool) return;
  try {
    let globalStatus = 'NORMAL';
    let alertReason = null;

    if (state.flamme === 1 || (state.gaz !== null && Number(state.gaz) > 2000)) {
      globalStatus = 'DANGER';
      alertReason =
        state.flamme === 1
          ? 'Flamme détectée'
          : `Niveau de gaz élevé (${state.gaz})`;
    } else if (
      state.porte_frigo === 1 ||
      (state.temperature !== null && Number(state.temperature) > 50)
    ) {
      globalStatus = 'WARNING';
      alertReason =
        state.porte_frigo === 1
          ? 'Porte du frigo ouverte'
          : `Température élevée (${state.temperature}°C)`;
    }

    await dbPool.execute(
      `INSERT INTO sensor_logs
       (gas_level, temperature, flame_detected, motion_detected, luminosity, fridge_open, light_on, window_open, global_status, alert_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        state.gaz ?? 0,
        state.temperature ?? 0,
        state.flamme ? 1 : 0,
        state.presence ? 1 : 0,
        state.luminosite ?? 0,
        state.porte_frigo ? 1 : 0,
        state.lumiere ? 1 : 0,
        state.fenetre ? 1 : 0,
        globalStatus,
        alertReason,
      ]
    );
  } catch (err) {
    console.error('Erreur insertion MySQL (sensor_logs) :', err.message);
  }
}

// Enregistre une alerte ou notification dans la table alerts
async function saveAlert(type, niveau, message, valeur) {
  if (!dbPool) return;
  try {
    await dbPool.execute(
      `INSERT INTO alerts (sensor_type, severity, alert_message, sensor_value)
       VALUES (?, ?, ?, ?)`,
      [
        type || 'general',
        niveau === 'warning' ? 'warning' : 'critical',
        `[${niveau}] ${type}: ${message} (${valeur ?? ''})`,
        valeur !== undefined && valeur !== null ? String(valeur) : null,
      ]
    );
  } catch (err) {
    console.error('Erreur insertion MySQL (alerts) :', err.message);
  }
}

// Enregistre chaque commande envoyée depuis le tableau de bord dans command_logs
async function saveCommand(target, action, source = 'dashboard', status = 'sent') {
  if (!dbPool) return;
  try {
    await dbPool.execute(
      `INSERT INTO command_logs (target, action, source, status)
       VALUES (?, ?, ?, ?)`,
      [target, action, source, status]
    );
  } catch (err) {
    console.error('Erreur insertion MySQL (command_logs) :', err.message);
  }
}

// ---------- Routes REST API pour le tableau de bord ----------

// Récupère l'historique des capteurs sur les X dernières minutes
app.get('/api/history', async (req, res) => {
  const minutes = Math.max(1, parseInt(req.query.minutes || '60', 10));
  if (!dbPool) return res.json([]);
  try {
    const [rows] = await dbPool.execute(
      `SELECT gas_level AS gaz, temperature, created_at
       FROM kitchen_logs
       WHERE created_at >= NOW() - INTERVAL ? MINUTE
       ORDER BY created_at ASC`,
      [minutes]
    );
    res.json(rows);
  } catch (err) {
    console.error('Erreur /api/history :', err.message);
    res.json([]);
  }
});

// Récupère les 50 dernières alertes enregistrées
app.get('/api/alerts', async (req, res) => {
  if (!dbPool) return res.json([]);
  try {
    const [rows] = await dbPool.execute(
      `SELECT id, sensor_type, severity, alert_message, sensor_value, is_resolved, created_at
       FROM alerts
       ORDER BY id DESC
       LIMIT 50`
    );
    res.json(rows);
  } catch (err) {
    console.error('Erreur /api/alerts :', err.message);
    res.json([]);
  }
});

// Endpoint réservé à l'état des actionneurs
app.get('/api/actuators', async (req, res) => {
  res.json([]);
});

// ---------- Connexion au broker MQTT EMQX ----------
const mqttClient = mqtt.connect(MQTT_URL, {
  username: MQTT_USERNAME,
  password: MQTT_PASSWORD,
  rejectUnauthorized: false,
});

mqttClient.on('connect', () => {
  console.log('Connecté au Broker EMQX avec succès !');
  mqttClient.subscribe(TOPICS, (err) => {
    if (err) {
      console.error('Erreur abonnement MQTT :', err.message);
    } else {
      console.log('Abonné aux topics MQTT smartCuisine/*');
    }
  });
});

mqttClient.on('error', (err) => {
  console.error('Erreur MQTT :', err.message);
});

// Traitement des messages reçus depuis l'ESP32 via MQTT
mqttClient.on('message', async (topic, messageBuffer) => {
  const valStr = messageBuffer.toString().trim();
  const lower = valStr.toLowerCase();
  let updated = false;

  if (topic === 'smartCuisine/capteurs/temperature') {
    const num = parseFloat(valStr);
    if (!Number.isNaN(num)) {
      state.temperature = num;
      updated = true;
    }
  } else if (topic === 'smartCuisine/capteurs/gaz') {
    const num = parseInt(valStr, 10);
    if (!Number.isNaN(num)) {
      state.gaz = num;
      updated = true;
    }
  } else if (topic === 'smartCuisine/capteurs/luminosite') {
    const num = parseInt(valStr, 10);
    if (!Number.isNaN(num)) {
      state.luminosite = num;
      updated = true;
    }
  } else if (topic === 'smartCuisine/capteurs/presence') {
    state.presence =
      lower.includes('présenc') ||
      lower.includes('presenc') ||
      lower.includes('detect') ||
      valStr === '1' ||
      lower === 'true'
        ? 1
        : 0;
    updated = true;
  } else if (topic === 'smartCuisine/flamme') {
    state.flamme =
      lower.includes('détect') ||
      lower.includes('detect') ||
      valStr === '1' ||
      lower === 'true'
        ? 1
        : 0;
    updated = true;
  } else if (topic === 'smartCuisine/porteFrigo') {
    state.porte_frigo =
      lower.includes('ouvert') || valStr === '1' || lower === 'true' ? 1 : 0;
    updated = true;
  } else if (topic === 'smartCuisine/eclairage') {
    state.lumiere =
      lower.includes('allum') || lower === 'on' || valStr === '1' || lower === 'true'
        ? 1
        : 0;
    updated = true;
  } else if (topic === 'smartCuisine/fenetre') {
    state.fenetre =
      lower.includes('ouvert') || lower === 'open' || valStr === '1' || lower === 'true'
        ? 1
        : 0;
    updated = true;
  } else if (topic === 'smartCuisine/notification') {
    await saveAlert('notification', 'critical', valStr, valStr);
    broadcastWS({
      event: 'alert',
      data: {
        id: Date.now(),
        created_at: new Date().toISOString(),
        type: 'notification',
        niveau: 'critical',
        message: valStr,
        valeur: valStr,
        resolue: 0,
      },
    });
  }

  // Persistance en base et diffusion temps réel si un état a changé
  if (updated) {
    await saveLog();
    await saveSensorLog();
    broadcastTelemetry();
  }
});

// ---------- Gestion WebSocket avec le tableau de bord ----------
wss.on('connection', (ws) => {
  console.log('Client WebSocket connecté sur le port', PORT);
  broadcastTelemetry();

  ws.on('message', async (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      const cmd = msg.cmd;
      const value = msg.value;

      if (cmd === 'lumiere') {
        mqttClient.publish('smartCuisine/commande/lumiere', String(value));
        if (value === 'on') state.lumiere = 1;
        if (value === 'off') state.lumiere = 0;
        await saveCommand('lumiere', String(value));
        broadcastTelemetry();
        ws.send(JSON.stringify({ event: 'ack', data: { ok: true, cmd, value } }));
      } else if (cmd === 'fenetre') {
        mqttClient.publish('smartCuisine/commande/fenetre', String(value));
        if (value === 'open') state.fenetre = 1;
        if (value === 'close') state.fenetre = 0;
        await saveCommand('fenetre', String(value));
        broadcastTelemetry();
        ws.send(JSON.stringify({ event: 'ack', data: { ok: true, cmd, value } }));
      } else if (cmd === 'urgence') {
        const mapped = value === 'stop' ? 'urgence' : 'rearmer';
        state.urgence = value === 'stop';
        mqttClient.publish('smartCuisine/commande/securite', mapped);
        await saveCommand('securite', mapped);
        broadcastTelemetry();
        ws.send(JSON.stringify({ event: 'ack', data: { ok: true, cmd, value } }));
      }
    } catch {
      // Ignore les messages WebSocket mal formés
    }
  });
});

// Démarrage de la base de données puis du serveur HTTP/WS
(async () => {
  await initDB();
  server.listen(PORT, () => {
    console.log(`Serveur Backend en cours d'exécution sur le port ${PORT}`);
  });
})();