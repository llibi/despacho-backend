// ============================================================
// SERVIDOR PRINCIPAL - Sistema de Despacho Logístico
// Stack: Node.js + Express + Supabase + Twilio WhatsApp
// ============================================================

const express = require("express");
const { createClient } = require("@supabase/supabase-js");
const twilio = require("twilio");
const cors = require("cors");

const app = express();
app.use(express.json());
app.use(cors());

// ── Clientes externos ──────────────────────────────────────
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);
const TWILIO_WHATSAPP_FROM = "whatsapp:+14155238886"; // número sandbox Twilio

// ── Configuración ──────────────────────────────────────────
const RADIO_BUSQUEDA_KM = 10;   // radio inicial de búsqueda
const RADIO_MAXIMO_KM   = 30;   // si no hay nadie, expande hasta acá
const GPS_TIMEOUT_MIN   = 15;   // camión inactivo si no reporta en X minutos
const TIEMPO_RESPUESTA_MIN = 5; // minutos que tiene el conductor para responder

// ==============================================================
// UTILIDADES
// ==============================================================

/**
 * Calcula distancia en km entre dos coordenadas (fórmula Haversine)
 */
function distanciaKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Formatea número de teléfono para WhatsApp
 */
function formatWhatsApp(telefono) {
  const limpio = telefono.replace(/\D/g, "");
  return `whatsapp:+${limpio}`;
}

/**
 * Tiempo estimado de llegada en minutos (aprox. 30km/h en ciudad)
 */
function etaMinutos(distanciaKm) {
  return Math.round((distanciaKm / 30) * 60);
}

// ==============================================================
// RUTAS - GPS DE CONDUCTORES
// ==============================================================

/**
 * POST /conductor/ubicacion
 * El conductor (o el GPS del camión) reporta su posición
 * 
 * Body: { conductor_id, lat, lon, fuente_gps: "celular"|"camion" }
 */
app.post("/conductor/ubicacion", async (req, res) => {
  const { conductor_id, lat, lon, fuente_gps = "celular" } = req.body;

  if (!conductor_id || !lat || !lon) {
    return res.status(400).json({ error: "Faltan datos: conductor_id, lat, lon" });
  }

  const { error } = await supabase.from("conductores").upsert({
    id: conductor_id,
    lat,
    lon,
    fuente_gps,
    ultima_vez: new Date().toISOString(),
    activo: true,
  });

  if (error) return res.status(500).json({ error: error.message });

  res.json({ ok: true, mensaje: "Ubicación registrada" });
});

/**
 * POST /conductor/estado
 * El conductor activa o desactiva su disponibilidad
 * 
 * Body: { conductor_id, activo: true|false }
 */
app.post("/conductor/estado", async (req, res) => {
  const { conductor_id, activo } = req.body;

  const { error } = await supabase
    .from("conductores")
    .update({ activo, ultima_vez: new Date().toISOString() })
    .eq("id", conductor_id);

  if (error) return res.status(500).json({ error: error.message });

  res.json({ ok: true });
});

// ==============================================================
// RUTAS - PEDIDOS DE TIENDAS
// ==============================================================

/**
 * POST /tienda/pedido
 * Una tienda solicita productos
 * 
 * Body: {
 *   tienda_id, tienda_nombre,
 *   lat, lon,
 *   productos: ["Arroz 10kg x5", "Aceite 1L x12"],
 *   telefono_tienda (opcional, para confirmarle)
 * }
 */
app.post("/tienda/pedido", async (req, res) => {
  const { tienda_id, tienda_nombre, lat, lon, productos, telefono_tienda } = req.body;

  if (!lat || !lon || !productos?.length) {
    return res.status(400).json({ error: "Faltan: lat, lon, productos" });
  }

  // 1. Guardar el pedido
  const { data: pedido, error: errPedido } = await supabase
    .from("pedidos")
    .insert({
      tienda_id,
      tienda_nombre,
      lat_tienda: lat,
      lon_tienda: lon,
      productos: JSON.stringify(productos),
      telefono_tienda,
      estado: "buscando_conductor",
      creado_en: new Date().toISOString(),
    })
    .select()
    .single();

  if (errPedido) return res.status(500).json({ error: errPedido.message });

  // 2. Buscar el conductor más cercano
  const resultado = await buscarYNotificarConductor(pedido, lat, lon, productos, tienda_nombre);

  if (!resultado.encontrado) {
    // Actualizar pedido como sin conductor disponible
    await supabase
      .from("pedidos")
      .update({ estado: "sin_conductor_disponible" })
      .eq("id", pedido.id);

    return res.json({
      ok: false,
      pedido_id: pedido.id,
      mensaje: "No hay conductores disponibles en la zona ahora mismo",
    });
  }

  res.json({
    ok: true,
    pedido_id: pedido.id,
    conductor_notificado: resultado.conductor_nombre,
    distancia_km: resultado.distancia.toFixed(1),
    eta_minutos: resultado.eta,
    mensaje: `Se notificó a ${resultado.conductor_nombre} (a ${resultado.distancia.toFixed(1)}km). Confirmará en máx. ${TIEMPO_RESPUESTA_MIN} min.`,
  });
});

/**
 * Lógica principal: buscar conductor disponible más cercano y notificarlo
 */
async function buscarYNotificarConductor(pedido, latTienda, lonTienda, productos, tiendaNombre) {
  const limiteInactividad = new Date(Date.now() - GPS_TIMEOUT_MIN * 60 * 1000).toISOString();

  // Obtener todos los conductores activos con GPS reciente
  const { data: conductores } = await supabase
    .from("conductores")
    .select("*")
    .eq("activo", true)
    .gte("ultima_vez", limiteInactividad);

  if (!conductores?.length) return { encontrado: false };

  // Calcular distancia a cada conductor y ordenar por cercanía
  const conDistancia = conductores
    .map((c) => ({
      ...c,
      distancia: distanciaKm(latTienda, lonTienda, c.lat, c.lon),
    }))
    .filter((c) => c.distancia <= RADIO_MAXIMO_KM)
    .sort((a, b) => a.distancia - b.distancia);

  if (!conDistancia.length) return { encontrado: false };

  // Intentar con el más cercano (si rechaza, el webhook de respuesta maneja el siguiente)
  const conductor = conDistancia[0];
  const eta = etaMinutos(conductor.distancia);
  const listaProd = productos.map((p, i) => `  ${i + 1}. ${p}`).join("\n");

  const mensaje =
    `🚛 *PEDIDO NUEVO*\n` +
    `📍 Tienda: *${tiendaNombre}*\n` +
    `📦 Productos solicitados:\n${listaProd}\n` +
    `📏 Distancia: *${conductor.distancia.toFixed(1)} km*\n` +
    `⏱ ETA estimado: *${eta} min*\n\n` +
    `¿Puedes atender este pedido?\n` +
    `Responde *SÍ* para aceptar o *NO* para rechazar.\n` +
    `_(Tienes ${TIEMPO_RESPUESTA_MIN} minutos para responder)_\n\n` +
    `ID pedido: ${pedido.id}`;

  // Enviar WhatsApp al conductor
  try {
    await twilioClient.messages.create({
      from: TWILIO_WHATSAPP_FROM,
      to: formatWhatsApp(conductor.telefono),
      body: mensaje,
    });

    // Guardar que este conductor fue notificado
    await supabase.from("pedidos").update({
      conductor_id: conductor.id,
      conductor_nombre: conductor.nombre,
      estado: "esperando_confirmacion",
      conductores_contactados: JSON.stringify([conductor.id]),
    }).eq("id", pedido.id);

    // Programar timeout: si no responde en X minutos, pasar al siguiente
    setTimeout(async () => {
      await manejarTimeoutConductor(pedido.id, conDistancia, 1);
    }, TIEMPO_RESPUESTA_MIN * 60 * 1000);

    return {
      encontrado: true,
      conductor_nombre: conductor.nombre,
      distancia: conductor.distancia,
      eta,
    };
  } catch (err) {
    console.error("Error enviando WhatsApp:", err.message);
    return { encontrado: false };
  }
}

/**
 * Si el conductor no respondió, pasar al siguiente de la lista
 */
async function manejarTimeoutConductor(pedidoId, listaConductores, indice) {
  const { data: pedido } = await supabase
    .from("pedidos")
    .select("estado, conductores_contactados")
    .eq("id", pedidoId)
    .single();

  // Si ya fue aceptado o rechazado explícitamente, no hacer nada
  if (pedido?.estado !== "esperando_confirmacion") return;

  // Intentar con el siguiente conductor
  if (indice < listaConductores.length) {
    const siguiente = listaConductores[indice];
    const contactados = JSON.parse(pedido.conductores_contactados || "[]");
    contactados.push(siguiente.id);

    const eta = etaMinutos(siguiente.distancia);
    const { data: pedidoFull } = await supabase
      .from("pedidos")
      .select("tienda_nombre, productos")
      .eq("id", pedidoId)
      .single();

    const productos = JSON.parse(pedidoFull.productos);
    const listaProd = productos.map((p, i) => `  ${i + 1}. ${p}`).join("\n");

    const mensaje =
      `🚛 *PEDIDO NUEVO*\n` +
      `📍 Tienda: *${pedidoFull.tienda_nombre}*\n` +
      `📦 Productos:\n${listaProd}\n` +
      `📏 Distancia: *${siguiente.distancia.toFixed(1)} km* | ⏱ ETA: *${eta} min*\n\n` +
      `¿Puedes atender?\nResponde *SÍ* o *NO*\nID: ${pedidoId}`;

    await twilioClient.messages.create({
      from: TWILIO_WHATSAPP_FROM,
      to: formatWhatsApp(siguiente.telefono),
      body: mensaje,
    });

    await supabase.from("pedidos").update({
      conductor_id: siguiente.id,
      conductor_nombre: siguiente.nombre,
      conductores_contactados: JSON.stringify(contactados),
    }).eq("id", pedidoId);

    setTimeout(async () => {
      await manejarTimeoutConductor(pedidoId, listaConductores, indice + 1);
    }, TIEMPO_RESPUESTA_MIN * 60 * 1000);
  } else {
    // No quedaron más conductores
    await supabase.from("pedidos").update({ estado: "sin_conductor_disponible" }).eq("id", pedidoId);
  }
}

// ==============================================================
// WEBHOOK - RESPUESTAS DE CONDUCTORES POR WHATSAPP
// ==============================================================

/**
 * POST /webhook/whatsapp
 * Twilio envía aquí cada mensaje que recibe
 */
app.post("/webhook/whatsapp", async (req, res) => {
  const mensajeRaw = (req.body.Body || "").trim().toUpperCase();
  const telefonoConductor = (req.body.From || "").replace("whatsapp:+", "");

  // Extraer ID del pedido del mensaje (el conductor puede incluirlo)
  // También buscamos el último pedido pendiente asignado a este conductor
  const { data: conductor } = await supabase
    .from("conductores")
    .select("id, nombre")
    .ilike("telefono", `%${telefonoConductor.slice(-10)}%`)
    .single();

  if (!conductor) {
    return res.type("text/xml").send(`<Response><Message>No te reconocemos en el sistema.</Message></Response>`);
  }

  // Buscar pedido en espera asignado a este conductor
  const { data: pedido } = await supabase
    .from("pedidos")
    .select("*")
    .eq("conductor_id", conductor.id)
    .eq("estado", "esperando_confirmacion")
    .order("creado_en", { ascending: false })
    .limit(1)
    .single();

  if (!pedido) {
    return res.type("text/xml").send(`<Response><Message>No tienes pedidos pendientes de confirmación.</Message></Response>`);
  }

  const esSi = ["SI", "SÍ", "S", "YES", "1", "ACEPTO", "OK"].some(w => mensajeRaw.startsWith(w));
  const esNo = ["NO", "N", "2", "RECHAZO", "CANCEL"].some(w => mensajeRaw.startsWith(w));

  if (esSi) {
    // Conductor acepta
    await supabase.from("pedidos").update({
      estado: "confirmado",
      confirmado_en: new Date().toISOString(),
    }).eq("id", pedido.id);

    // Notificar a la tienda si tiene teléfono
    if (pedido.telefono_tienda) {
      const eta = etaMinutos(
        distanciaKm(pedido.lat_tienda, pedido.lon_tienda,
          /* necesitamos lat/lon del conductor – guardadas en conductores */
          0, 0) // placeholder; en prod obtener de la tabla conductores
      );
      await twilioClient.messages.create({
        from: TWILIO_WHATSAPP_FROM,
        to: formatWhatsApp(pedido.telefono_tienda),
        body:
          `✅ *¡Pedido confirmado!*\n` +
          `El conductor *${conductor.nombre}* va en camino.\n` +
          `📦 Productos: ${JSON.parse(pedido.productos).join(", ")}\n` +
          `⏱ Llegada estimada: pronto.\n\n` +
          `Pedido #${pedido.id}`,
      });
    }

    return res.type("text/xml").send(
      `<Response><Message>✅ Pedido #${pedido.id} aceptado. La tienda ${pedido.tienda_nombre} fue notificada. ¡Gracias!</Message></Response>`
    );
  }

  if (esNo) {
    // Conductor rechaza → el timeout manejará el siguiente (o forzar ahora)
    await supabase.from("pedidos").update({
      estado: "esperando_confirmacion", // sigue en espera, pero ya no asignado a este
      conductor_id: null,
    }).eq("id", pedido.id);

    return res.type("text/xml").send(
      `<Response><Message>Entendido, buscaremos otro conductor para este pedido.</Message></Response>`
    );
  }

  // Mensaje no reconocido
  res.type("text/xml").send(
    `<Response><Message>No entendí tu respuesta. Escribe *SÍ* para aceptar o *NO* para rechazar el pedido #${pedido.id}.</Message></Response>`
  );
});

// ==============================================================
// RUTAS DE CONSULTA / DASHBOARD
// ==============================================================

// Ver todos los conductores activos con su ubicación
app.get("/conductores/activos", async (req, res) => {
  const limite = new Date(Date.now() - GPS_TIMEOUT_MIN * 60 * 1000).toISOString();
  const { data } = await supabase
    .from("conductores")
    .select("id, nombre, lat, lon, fuente_gps, ultima_vez")
    .eq("activo", true)
    .gte("ultima_vez", limite);
  res.json(data || []);
});

// Ver pedidos recientes
app.get("/pedidos", async (req, res) => {
  const { data } = await supabase
    .from("pedidos")
    .select("*")
    .order("creado_en", { ascending: false })
    .limit(50);
  res.json(data || []);
});

// Ver detalle de un pedido
app.get("/pedidos/:id", async (req, res) => {
  const { data } = await supabase
    .from("pedidos")
    .select("*")
    .eq("id", req.params.id)
    .single();
  res.json(data);
});

// ==============================================================
// INICIO DEL SERVIDOR
// ==============================================================
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚛 Servidor corriendo en puerto ${PORT}`);
});
