#include "DHT.h"
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ESP32Servo.h>

//WIFI
const char* ssid = "Wokwi-GUEST";
const char* password = "";

//MQTT Broker
const char* mqtt_server = "eaa0fd2e.ala.eu-central-1.emqxsl.com";
const int mqtt_port = 8883;
const char* mqtt_user = "";
const char* mqtt_pass = "";

WiFiClientSecure wifiClient;
PubSubClient mqtt_client(wifiClient);

Servo servoGaz;
Servo servoFenetre;
Servo servoPorteFrigo;

//Capteurs
#define MQPIN 34             //Capteur de gaz
#define PIR_PIN 2            //Capteur de mouvement
#define FLAME_PIN 27         //Capteur de flamme
#define PORTE_FRIGO_PIN 5    //Capteur de porte du frigo
#define LDR_PIN 32           //Capteur de luminosité
#define DHTPIN 4             //Capteur de température
#define DHTTYPE DHT22
DHT dht(DHTPIN, DHTTYPE);

//Actionneurs
#define servoGaz_PIN 13
#define servoFenetre_PIN 14
#define servoPorteFrigo_PIN 26
#define SPRINKLER_PIN 25
#define BUZZER 18
#define LED_ROUGE 19
#define LED_BLANCHE 21

//Seuils
#define SEUIL_GAZ 2000
#define SEUIL_FUMEE 1200
#define SEUIL_NUIT 1500
#define SEUIL_TEMP_FENETRE 50.0

bool flammeDetecte = false;
bool fuiteGaz = false;
bool mouvementDetecte = false;
bool fireAlert = false;
bool gazAlert = false;
bool arretUrgence = false;
String modeFenetre = "auto";
String modeEclairage = "auto";
char message[10];

//Topics
const char* topic_temp         = "smartCuisine/capteurs/temperature";
const char* topic_gaz          = "smartCuisine/capteurs/gaz";
const char* topic_luminosite   = "smartCuisine/capteurs/luminosite";
const char* topic_presence     = "smartCuisine/capteurs/presence";
const char* topic_flamme       = "smartCuisine/flamme";
const char* topic_fenetre      = "smartCuisine/fenetre";
const char* topic_eclairage    = "smartCuisine/eclairage";
const char* topic_porteFrigo   = "smartCuisine/porteFrigo";
const char* topic_notification = "smartCuisine/notification";

void reconnectMQTT() {
  Serial.println("Reconnexion au MQTT broker...");
  if (mqtt_client.connect("SmartCuisine_ESP32", mqtt_user, mqtt_pass)){
    Serial.println("MQTT Connecté");
    mqtt_client.subscribe("smartCuisine/commande/#");
  }
}

void callback(char* topic, byte* payload, unsigned int length) {
  Serial.print("Message reçu ["); 
  Serial.print(topic); 
  Serial.print("] ");
  String commande = "";
  for (int i = 0; i < length; i++) {
    commande += (char)payload[i];
  }
  commande.trim();

  Serial.print("Message: ");
  Serial.println(commande);

  if(String(topic) == "smartCuisine/commande/fenetre"){
    if(commande == "open" || commande == "close" || commande == "auto"){
      modeFenetre = commande;
      if(!arretUrgence && !flammeDetecte && !fuiteGaz){
        if(commande == "open") {
          servoFenetre.write(90);
          mqtt_client.publish(topic_fenetre, "Ouverte");
        } 
        else if(commande == "close") {
          servoFenetre.write(0);
          mqtt_client.publish(topic_fenetre, "Fermée");
        }
      }
    }
  }
  else if(String(topic) == "smartCuisine/commande/lumiere"){
    if (commande == "on" || commande == "off" || commande == "auto"){
      modeEclairage = commande;
      if(commande == "on"){
        digitalWrite(LED_BLANCHE, HIGH);
        mqtt_client.publish(topic_eclairage, "Allumée");
      } 
      else if(commande == "off") {
        digitalWrite(LED_BLANCHE, LOW);
        mqtt_client.publish(topic_eclairage, "Éteinte");
      }
    }
  }
  else if(String(topic) == "smartCuisine/commande/securite"){
    if(commande == "urgence"){
      arretUrgence = true;
      servoGaz.write(0);
      noTone(BUZZER);
      digitalWrite(BUZZER, LOW);
      digitalWrite(LED_ROUGE, LOW);
      digitalWrite(SPRINKLER_PIN, LOW);
      servoFenetre.write(90);
      mqtt_client.publish(topic_fenetre, "Ouverte");
      mqtt_client.publish(topic_notification, "Arrêt d'urgence activé : gaz coupé et alarme désactivée");
    }
    else if(commande == "rearmer"){
      arretUrgence = false;
      gazAlert = false;
      fireAlert = false;
      modeFenetre = "auto";
      mqtt_client.publish(topic_notification, "Système réarmé : surveillance normale active");
    }
  }
}

void setup() {
  Serial.begin(115200);

  //Configuration WIFI
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  delay(100);
  WiFi.begin(ssid, password);
  Serial.print("Connexion au WiFi ");
  Serial.print(ssid);
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\nWiFi Connecté !");
  wifiClient.setInsecure();

  //Configuration MQTT
  mqtt_client.setServer(mqtt_server, mqtt_port);
  mqtt_client.setCallback(callback);
  Serial.println("Connexion au MQTT broker... ");
  if(mqtt_client.connect("SmartCuisine_ESP32", mqtt_user, mqtt_pass)){
    Serial.println("MQTT Connecté");
    mqtt_client.subscribe("smartCuisine/commande/#");
  }
  
  dht.begin();
  servoGaz.attach(servoGaz_PIN);
  servoFenetre.attach(servoFenetre_PIN);
  servoPorteFrigo.attach(servoPorteFrigo_PIN);
  servoGaz.write(90);    
  servoFenetre.write(0);   
  servoPorteFrigo.write(0);

  pinMode(FLAME_PIN, INPUT_PULLUP);
  pinMode(PIR_PIN, INPUT);
  pinMode(PORTE_FRIGO_PIN, INPUT_PULLUP);
  pinMode(SPRINKLER_PIN, OUTPUT);
  pinMode(BUZZER, OUTPUT);
  pinMode(LED_ROUGE, OUTPUT);
  pinMode(LED_BLANCHE, OUTPUT);
  digitalWrite(SPRINKLER_PIN, LOW);
  digitalWrite(BUZZER, LOW);
  digitalWrite(LED_ROUGE, LOW);
  digitalWrite(LED_BLANCHE, LOW);
}

void loop() {
  if(!mqtt_client.connected()){
    reconnectMQTT();
  }
  mqtt_client.loop();

  //Température
  float temperature = dht.readTemperature();
  if(!isnan(temperature)){
    sprintf(message, "%.1f", temperature);
    mqtt_client.publish(topic_temp, message);
  }
  
  //GAZ
  int valeurGaz = analogRead(MQPIN);
  sprintf(message, "%d", valeurGaz);
  mqtt_client.publish(topic_gaz, message);
  if(valeurGaz > SEUIL_GAZ){
    fuiteGaz = true;
    if(!gazAlert && !arretUrgence){
      mqtt_client.publish(topic_notification, "Fuite de gaz!");
      gazAlert = true;
    }
  } else{
    fuiteGaz = false;
    gazAlert = false;
  }

  //Flamme (bouton avec INPUT_PULLUP : appuyé = LOW -> flamme active)
  int etatFlamme = (digitalRead(FLAME_PIN) == LOW) ? HIGH : LOW;
  if(etatFlamme == HIGH && valeurGaz > SEUIL_FUMEE && !isnan(temperature) && temperature > 35.0){
    flammeDetecte = true;
    if(!arretUrgence){
      digitalWrite(SPRINKLER_PIN, HIGH);
    }
    mqtt_client.publish(topic_flamme, "Détectée");
    if(!fireAlert && !arretUrgence){
      mqtt_client.publish(topic_notification, "Flamme détectée!");
      fireAlert = true;
    }
  } else{
    mqtt_client.publish(topic_flamme, "Aucune");
    if(fireAlert || flammeDetecte){
      flammeDetecte = false;
      fireAlert = false;
      digitalWrite(SPRINKLER_PIN, LOW);
    }
  }

  //Actionneurs: buzzer, LED rouge et Fenêtre
  if(arretUrgence){
    servoGaz.write(0);
    noTone(BUZZER);
    digitalWrite(BUZZER, LOW);
    digitalWrite(LED_ROUGE, LOW);
    digitalWrite(SPRINKLER_PIN, LOW);
    servoFenetre.write(90);
    mqtt_client.publish(topic_fenetre, "Ouverte");
  }
  else if(flammeDetecte || fuiteGaz){
    servoGaz.write(0);
    tone(BUZZER, 1000);
    digitalWrite(LED_ROUGE, HIGH);
    servoFenetre.write(90);
    mqtt_client.publish(topic_fenetre, "Ouverte");
  } 
  else{
    servoGaz.write(90);
    noTone(BUZZER);
    digitalWrite(BUZZER, LOW);
    digitalWrite(LED_ROUGE, LOW);

    if(modeFenetre == "open"){
      servoFenetre.write(90);
      mqtt_client.publish(topic_fenetre, "Ouverte");
    }
    else if(modeFenetre == "close"){
      servoFenetre.write(0);
      mqtt_client.publish(topic_fenetre, "Fermée");
    }
    else{  //Mode AUTO
      if(!isnan(temperature) && temperature > SEUIL_TEMP_FENETRE){
        servoFenetre.write(90);
        mqtt_client.publish(topic_fenetre, "Ouverte");
      } else{
        servoFenetre.write(0);
        mqtt_client.publish(topic_fenetre, "Fermée");
      }
    }
  }

  //Mouvement
  int valeurPIR = digitalRead(PIR_PIN);
  if(valeurPIR == HIGH){
    mqtt_client.publish(topic_presence, "Présence");
    mouvementDetecte = true;
  } else{
    mqtt_client.publish(topic_presence, "Vide");
    mouvementDetecte = false;
  }

  //Luminosité
  int valeurLDR = analogRead(LDR_PIN);
  sprintf(message, "%d", valeurLDR);
  mqtt_client.publish(topic_luminosite, message);

  if(modeEclairage == "on"){
    digitalWrite(LED_BLANCHE, HIGH);
    mqtt_client.publish(topic_eclairage, "Allumée");
  }
  else if(modeEclairage == "off"){
    digitalWrite(LED_BLANCHE, LOW);
    mqtt_client.publish(topic_eclairage, "Éteinte");
  }
  else{      //Mode AUTO
    if(valeurLDR < SEUIL_NUIT && mouvementDetecte) {
      digitalWrite(LED_BLANCHE, HIGH);
      mqtt_client.publish(topic_eclairage, "Allumée");
    } 
    else{
      digitalWrite(LED_BLANCHE, LOW);
      mqtt_client.publish(topic_eclairage, "Éteinte");
    }
  }

  //Porte du Frigo
  int etatPorteFrigo = digitalRead(PORTE_FRIGO_PIN);
  if(etatPorteFrigo == HIGH){
    if(!mouvementDetecte){
      servoPorteFrigo.write(0);
      mqtt_client.publish(topic_porteFrigo, "Fermée");
    }else{
      mqtt_client.publish(topic_porteFrigo, "Ouverte");
    }
  }
  else{
    mqtt_client.publish(topic_porteFrigo, "Fermée");
  }

  delay(2000);
}