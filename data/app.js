// OPENDOM PWA - Application JavaScript améliorée
const REMOTE_MODE = new URLSearchParams(window.location.search).get('mode') === 'remote';

// Limites des identifiants : identiques a include/Credentials.h (octets UTF-8)
const CRED_LIMITS = {
    userMin: 3, userMax: 32,
    loginPwMin: 6, rootPwMin: 6, pwMax: 64,
    apSsidMin: 1, apSsidMax: 32, apPwMin: 8, apPwMax: 63
};

class OpenDOMApp {
    constructor() {
        this.authenticated = false;
        this.currentUser = '';
        this.sensors = new Map();
        this.actuators = new Map();
        this.rules = new Map();
        this.updateInterval = null;
        this.currentEditingDevice = null;
        this.currentEditingRule = null;
        this.pendingAction = null;
        this.activeTab = 'devices';
        this.remoteMode = REMOTE_MODE;
        this.forceLocalMode = new URLSearchParams(window.location.search).get('local') === '1';
        this.remoteClient = null;
        this.remoteBase = '';
        this.remoteDeviceOnline = false;
        this.remoteRequestCounter = 0;
        this.pendingRemoteRequests = new Map();
        this.remoteSigningKeyCache = null;
        this.mqttLoadPromise = null;
        this.credMode = null;            // 'username' | 'password' | 'root' | 'ap_name' | 'ap_pass'
        this.settingsInfo = {};          // valeurs affichees dans Parametres (aucun secret)
        this.wifiStatusInterval = null;
        
        this.init();
    }

    init() {
        this.initEventListeners();
        this.initTheme();
        if (this.remoteMode) {
            this.initRemoteMode();
            return;
        }
        this.initServiceWorker();
        
        // Check if already authenticated
        const token = localStorage.getItem('auth_token');
        if (token) {
            // Verifier que la session est encore valide cote ESP32
            fetch('/api/system').then(async (response) => {
                if (!response.ok) {
                    localStorage.removeItem('auth_token');
                    localStorage.removeItem('current_user');
                    this.showLoginScreen();
                    return;
                }
                const data = await response.json();
                if (data.setupRequired && !this.forceLocalMode) {
                    window.location.replace('/setup');
                    return;
                }
                this.authenticated = true;
                this.currentUser = localStorage.getItem('current_user') || '';
                this.showMainApp();
                this.startDataUpdates();
            }).catch(() => { this.showLoginScreen(); });
        }
    }

    initRemoteMode() {
        const manifest = document.querySelector('link[rel="manifest"]');
        if (manifest) manifest.remove();
        document.getElementById('remoteConnectionFields').classList.remove('hidden');
        document.getElementById('localDeviceManagement').classList.remove('hidden');
        document.getElementById('remoteDevicesView').classList.add('hidden');
        document.getElementById('localSystemSettingsCard').classList.add('hidden');
        document.getElementById('remoteSettingsView').classList.remove('hidden');
        document.getElementById('username').placeholder = 'Utilisateur MQTT';
        // Version 5 : blocs propres au mode distant / local (voir .remote-only / .local-only)
        document.body.classList.add('remote-mode');
        document.querySelectorAll('.remote-only').forEach((el) => el.classList.remove('hidden'));
        document.getElementById('password').placeholder = 'Mot de passe MQTT';

        const saved = (key) => {
            try {
                return localStorage.getItem('opendom_remote_' + key) || '';
            } catch (error) {
                return '';
            }
        };
        document.getElementById('brokerHost').value = saved('host');
        document.getElementById('brokerPort').value = saved('port') || '8084';
        document.getElementById('brokerPath').value = saved('path') || '/mqtt';
        document.getElementById('brokerBase').value = saved('base');
        document.getElementById('username').value = saved('user');

        // Version 5 : lien d'invitation. Les reglages du serveur sont dans la partie "#..." de
        // l'adresse (jamais envoyee a un serveur web) ; le mot de passe n'y est jamais mis.
        try {
            const invite = new URLSearchParams(window.location.hash.replace(/^#/, ''));
            const map = { host: 'brokerHost', port: 'brokerPort', path: 'brokerPath', base: 'brokerBase', user: 'username' };
            let used = false;
            Object.keys(map).forEach((key) => {
                const value = (invite.get(key) || '').trim();
                if (value) { document.getElementById(map[key]).value = value; used = true; }
            });
            if (used) {
                document.getElementById('remoteInviteHint').classList.remove('hidden');
                document.getElementById(invite.get('user') ? 'password' : 'username').focus();
            }
        } catch (error) {
            console.warn('Lien d’invitation illisible.', error);
        }

        this.mqttLoadPromise = this.loadMqttLibrary();
        this.mqttLoadPromise.catch((error) => {
            document.getElementById('loginError').textContent = error.message;
            this.mqttLoadPromise = null;
        });
    }

    async loadMqttLibrary() {
        const sources = [
            'https://cdn.jsdelivr.net/npm/mqtt@5.3.5/dist/mqtt.min.js',
            'https://unpkg.com/mqtt@5.3.5/dist/mqtt.min.js'
        ];
        for (const source of sources) {
            try {
                await new Promise((resolve, reject) => {
                    const script = document.createElement('script');
                    const timeout = setTimeout(() => {
                        script.remove();
                        reject(new Error('Délai dépassé pendant le chargement MQTT.'));
                    }, 15000);
                    script.src = source;
                    script.onload = () => {
                        clearTimeout(timeout);
                        if (typeof mqtt !== 'undefined') {
                            resolve();
                        } else {
                            script.remove();
                            reject(new Error('Le script chargé ne fournit pas MQTT.'));
                        }
                    };
                    script.onerror = () => {
                        clearTimeout(timeout);
                        script.remove();
                        reject(new Error('Chargement refusé depuis ' + new URL(source).hostname));
                    };
                    document.head.appendChild(script);
                });
                return;
            } catch (error) {
                console.warn('Échec du chargement MQTT depuis ' + source, error);
            }
        }

        throw new Error('Bibliothèque MQTT indisponible. Vérifiez la connexion Internet ou le blocage des CDN.');
    }

    setRemoteStatus(text, state) {
        const badge = document.getElementById('connectionBadge');
        badge.textContent = text;
        badge.className = 'connection-badge' + (state ? ' ' + state : '');
        document.getElementById('remoteBrokerStatus').textContent = text;
        document.getElementById('remoteDeviceStatus').textContent =
            this.remoteDeviceOnline ? 'En ligne' : 'Hors ligne';
        document.getElementById('remoteTopicStatus').textContent = this.remoteBase || '--';
        document.getElementById('remoteMqttUser').textContent = this.currentUser || '--';
        this.renderSettingsInfo(this.settingsInfo);
    }

    async handleRemoteLogin() {
        const errorDiv = document.getElementById('loginError');
        errorDiv.textContent = '';
        if (typeof mqtt === 'undefined') {
            errorDiv.textContent = 'Chargement de la bibliothèque MQTT…';
            try {
                if (!this.mqttLoadPromise) this.mqttLoadPromise = this.loadMqttLibrary();
                await this.mqttLoadPromise;
            } catch (error) {
                this.mqttLoadPromise = null;
                errorDiv.textContent = error.message;
                return;
            }
        }
        if (typeof mqtt === 'undefined') {
            errorDiv.textContent = 'Bibliothèque MQTT chargée mais indisponible. Rechargez la page.';
            return;
        }

        // Version 5 : saisie toleree (adresse collee avec "wss://", espaces, "/" en trop)
        let host = document.getElementById('brokerHost').value.trim()
            .replace(/^[a-z]+:\/\//i, '').replace(/[/:].*$/, '');
        const port = document.getElementById('brokerPort').value.trim();
        let path = document.getElementById('brokerPath').value.trim() || '/mqtt';
        if (path.charAt(0) !== '/') path = '/' + path;
        const base = document.getElementById('brokerBase').value.trim().replace(/^\/+|\/+$/g, '');
        const username = document.getElementById('username').value.trim();
        const password = document.getElementById('password').value;
        document.getElementById('brokerHost').value = host;
        document.getElementById('brokerPath').value = path;
        document.getElementById('brokerBase').value = base;
        const missing = [];
        if (!host || !/^[A-Za-z0-9.-]+$/.test(host)) missing.push('l’adresse du serveur MQTT');
        if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) missing.push('le port (8084 en général)');
        if (!base) missing.push('le topic de la carte');
        if (!username) missing.push('l’utilisateur MQTT');
        if (!password) missing.push('le mot de passe MQTT');
        if (missing.length) {
            errorDiv.textContent = 'À vérifier : ' + missing.join(', ') + '.';
            return;
        }

        this.remoteBase = base;
        this.setRemoteStatus('Connexion…', 'warning');
        try {
            const settings = { host, port, path, base };
            Object.keys(settings).forEach((key) => {
                localStorage.setItem('opendom_remote_' + key, settings[key]);
            });
            localStorage.setItem('opendom_remote_user', username);
        } catch (error) {
            console.warn('Impossible de mémoriser les paramètres MQTT.', error);
        }

        if (this.remoteClient) this.remoteClient.end(true);
        clearTimeout(this.remoteConnectWatchdog);
        clearTimeout(this.remoteDeviceWatchdog);
        try {
            this.remoteClient = mqtt.connect('wss://' + host + ':' + port + path, {
                username: username,
                password: password,
                clientId: 'opendom-web-' + Math.random().toString(16).slice(2, 10),
                clean: true,
                reconnectPeriod: 3000,
                connectTimeout: 10000,
                keepalive: 30
            });
        } catch (error) {
            errorDiv.textContent = 'Impossible de démarrer la connexion MQTT : ' + error.message;
            this.setRemoteStatus('Erreur de connexion', 'danger');
            return;
        }

        // Serveur injoignable : sans ce delai, la page restait sur l'ecran de connexion sans rien dire
        const client = this.remoteClient;
        this.remoteConnectWatchdog = setTimeout(() => {
            if (this.remoteClient !== client || client.connected) return;
            client.end(true);
            this.setRemoteStatus('Serveur injoignable', 'danger');
            errorDiv.textContent = 'Le serveur MQTT ne répond pas depuis ce réseau. Vérifiez l’adresse du serveur (« ' +
                host + ' ») et le port (' + port + '). Si l’adresse est correcte, ce réseau bloque peut-être ce port : ' +
                'essayez avec les données mobiles ou un autre Wi-Fi.';
        }, 15000);

        this.remoteClient.on('connect', () => {
            clearTimeout(this.remoteConnectWatchdog);
            // Carte muette : le topic saisi est souvent en cause (majuscules, faute de frappe)
            clearTimeout(this.remoteDeviceWatchdog);
            this.remoteDeviceWatchdog = setTimeout(() => {
                if (this.remoteClient === client && client.connected && !this.remoteDeviceOnline) {
                    this.updateRemoteWifiBanner();
                }
            }, 8000);
            this.authenticated = true;
            this.currentUser = username;
            this.remoteClient.subscribe([
                base + '/status',
                base + '/sensors',
                base + '/actuators',
                base + '/config/response'
            ], { qos: 1 }, (error) => {
                if (error) {
                    errorDiv.textContent = 'Connexion établie, mais impossible de s’abonner aux données MQTT.';
                    console.error('MQTT subscribe error:', error);
                    return;
                }
                this.showMainApp();
                this.setRemoteStatus('Serveur connecté', 'online');
                errorDiv.textContent = '';
            });
        });
        this.remoteClient.on('reconnect', () => {
            this.setRemoteStatus('Reconnexion…', 'warning');
        });
        this.remoteClient.on('close', () => {
            this.remoteDeviceOnline = false;
            this.hideWifiBanner();
            this.setRemoteStatus('Déconnecté', 'offline');
            this.updateDeviceCards();
            this.pendingRemoteRequests.forEach((request, requestId) => {
                clearTimeout(request.timeout);
                request.reject(new Error('Connexion MQTT interrompue.'));
                this.pendingRemoteRequests.delete(requestId);
            });
        });
        this.remoteClient.on('error', (error) => {
            const raw = String((error && error.message) || '');
            const code = error && error.code;
            let message;
            if (code === 4 || code === 5 || code === 134 || code === 135 || /not authori[sz]ed|bad user ?name|password/i.test(raw)) {
                // Identifiants refuses : inutile de reessayer en boucle
                client.end(true);
                clearTimeout(this.remoteConnectWatchdog);
                message = 'Utilisateur ou mot de passe MQTT refusé par le serveur. Attention : il faut le compte MQTT ' +
                    '(créé chez le fournisseur du serveur), pas le nom d’utilisateur de l’interface locale de la carte. ' +
                    'Majuscules et minuscules comptent.';
            } else {
                message = 'Échec MQTT : ' + (raw || 'vérifiez l’adresse du serveur et le port.');
            }
            errorDiv.textContent = message;
            this.setRemoteStatus('Erreur de connexion', 'danger');
            if (this.authenticated) this.showInternalNotification(message);
        });
        this.remoteClient.on('message', (topic, payload) => {
            this.handleRemoteMessage(topic, payload.toString());
        });
    }

    handleRemoteMessage(topic, text) {
        if (topic === this.remoteBase + '/config/response') {
            let response;
            try {
                response = JSON.parse(text);
            } catch (error) {
                console.warn('Réponse MQTT de configuration invalide.');
                return;
            }
            const pending = this.pendingRemoteRequests.get(response.requestId);
            if (!pending) return;
            clearTimeout(pending.timeout);
            this.pendingRemoteRequests.delete(response.requestId);
            if (!response.success) {
                pending.reject(new Error(response.error || 'La carte a refusé la configuration.'));
            } else {
                pending.resolve(response);
            }
            return;
        }

        if (topic === this.remoteBase + '/status') {
            this.remoteDeviceOnline = text === 'online';
            this.updateRemoteWifiBanner();
            this.setRemoteStatus(
                this.remoteClient && this.remoteClient.connected ? 'Serveur connecté' : 'Déconnecté',
                this.remoteClient && this.remoteClient.connected ? 'online' : 'offline'
            );
            this.updateDeviceCards();
            return;
        }

        let data;
        try {
            data = JSON.parse(text);
        } catch (error) {
            console.warn('Message MQTT JSON invalide sur ' + topic);
            return;
        }

        if (topic === this.remoteBase + '/sensors' && Array.isArray(data.sensors)) {
            data.sensors.forEach((reading) => {
                if (!reading.id) return;
                const sensor = Object.assign({}, this.sensors.get(reading.id), reading, {
                    sensor_type: reading.type || reading.sensor_type,
                    enabled: true
                });
                this.sensors.set(reading.id, sensor);
            });
            this.updateDeviceCards();
            data.sensors.forEach((reading) => this.updateSensorReading(reading));
        } else if (topic === this.remoteBase + '/actuators' && Array.isArray(data.actuators)) {
            data.actuators.forEach((reading) => {
                if (!reading.id) return;
                this.actuators.set(reading.id, Object.assign({}, this.actuators.get(reading.id), reading, {
                    actuator_type: reading.type || reading.actuator_type,
                    enabled: true
                }));
            });
            this.updateDeviceCards();
        }
    }

    async requestRemoteConfig(operation, config) {
        const request = { operation, requestId: this.createRemoteRequestId() };
        if (operation === 'set') {
            if (!this.rootPassword) {
                throw new Error('Mot de passe administrateur requis.');
            }
            const configJson = JSON.stringify({ devices: config.devices, rules: config.rules });
            const ts = Math.floor(Date.now() / 1000);
            request.ts = ts;
            request.configJson = configJson;
            request.sig = await this.signRemoteConfig(this.rootPassword, request.requestId, ts, configJson);
        }
        const response = await this.publishRemoteRequest(request);
        if (response.info) this.renderSettingsInfo(response.info);
        return response.config || {};
    }

    // Cle de signature = PBKDF2-SHA256(mot de passe root, "opendom-config-v1:" + topic, 10000)
    // Doit rester identique a src/Remote.cpp et OPENDOM_PBKDF2_ITERATIONS (include/Security.h).
    async getRemoteSigningKey(rootPassword) {
        if (!window.crypto || !window.crypto.subtle) {
            throw new Error('Signature impossible : ouvrez la page en HTTPS (ou en fichier local).');
        }
        const marker = rootPassword + '\u001f' + this.remoteBase;
        if (this.remoteSigningKeyCache && this.remoteSigningKeyCache.marker === marker) {
            return this.remoteSigningKeyCache.key;
        }
        const encoder = new TextEncoder();
        const passwordKey = await crypto.subtle.importKey(
            'raw', encoder.encode(rootPassword), 'PBKDF2', false, ['deriveBits']);
        const bits = await crypto.subtle.deriveBits({
            name: 'PBKDF2',
            hash: 'SHA-256',
            salt: encoder.encode('opendom-config-v1:' + this.remoteBase),
            iterations: 10000
        }, passwordKey, 256);
        const key = await crypto.subtle.importKey(
            'raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        this.remoteSigningKeyCache = { marker, key };
        return key;
    }

    async signRemoteConfig(rootPassword, requestId, ts, configJson) {
        const key = await this.getRemoteSigningKey(rootPassword);
        const message = ['opendom-config-v1', this.remoteBase, requestId, String(ts), configJson].join('\n');
        const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
        return Array.from(new Uint8Array(signature))
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join('');
    }

    createRemoteRequestId() {
        return 'web-' + Date.now().toString(36) + '-' +
            (++this.remoteRequestCounter).toString(36) + '-' +
            Math.random().toString(36).slice(2, 8);
    }

    publishRemoteRequest(request) {
        if (!this.remoteClient || !this.remoteClient.connected) {
            return Promise.reject(new Error('La connexion MQTT est indisponible.'));
        }
        const requestId = request.requestId || this.createRemoteRequestId();
        const payload = Object.assign({}, request, { requestId });

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.pendingRemoteRequests.delete(requestId);
                reject(new Error('La carte ne répond pas à la demande de configuration.'));
            }, 15000);
            this.pendingRemoteRequests.set(requestId, { resolve, reject, timeout });
            this.remoteClient.publish(
                this.remoteBase + '/config/request',
                JSON.stringify(payload),
                { qos: 1 },
                (error) => {
                    if (!error) return;
                    clearTimeout(timeout);
                    this.pendingRemoteRequests.delete(requestId);
                    reject(new Error('Impossible d’envoyer la configuration : ' + error.message));
                }
            );
        });
    }

    initEventListeners() {
        // Login form
        document.getElementById('loginForm').addEventListener('submit', (e) => {
            e.preventDefault();
            this.handleLogin();
        });

        // Navigation (sans surveillance)
        document.querySelectorAll('.nav-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const section = e.currentTarget.dataset.section;
                this.showSection(section);
            });
        });

        // Profile modal
        document.getElementById('profileBtn').addEventListener('click', () => {
            this.showProfileModal();
        });

        document.getElementById('logoutBtn').addEventListener('click', () => {
            this.handleLogout();
        });

        // Settings toggles
        document.getElementById('themeToggle').addEventListener('click', () => {
            this.toggleTheme();
        });

        document.getElementById('notificationToggle').addEventListener('click', () => {
            this.toggleNotifications();
        });

        document.getElementById('testNotificationBtn').addEventListener('click', () => {
            this.showNotification('Test OPENDOM', 'Alerte de test avec son et vibration!');
        });

        document.getElementById('wifiSettingsBtn').addEventListener('click', () => {
            this.openWifiConfigModal();
        });
        document.getElementById('wifiConfigForm').addEventListener('submit', (event) => {
            event.preventDefault();
            this.saveWifiConfig();
        });
        document.getElementById('closeWifiConfig').addEventListener('click', () => {
            this.hideWifiConfigModal();
        });
        document.getElementById('cancelWifiConfig').addEventListener('click', () => {
            this.hideWifiConfigModal();
        });

        // Tab management
        document.querySelectorAll('.tab-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                const tab = e.currentTarget.dataset.tab;
                this.switchTab(tab);
            });
        });

        // Device management
        document.getElementById('addDeviceBtn').addEventListener('click', () => {
            this.showAddDeviceModal();
        });

        // Rule management
        document.getElementById('addRuleBtn').addEventListener('click', () => {
            this.showAddRuleModal();
        });

        document.getElementById('ruleForm').addEventListener('submit', (e) => {
            e.preventDefault();
            this.handleRuleSubmit();
        });

        document.getElementById('triggerType').addEventListener('change', (e) => {
            this.updateRuleFormSections(e.target.value);
        });

        document.getElementById('addConditionBtn').addEventListener('click', () => {
            this.addConditionField();
        });

        document.getElementById('addActionBtn').addEventListener('click', () => {
            this.addActionField();
        });

        // Device form
        document.getElementById('deviceForm').addEventListener('submit', (e) => {
            e.preventDefault();
            this.handleDeviceSubmit();
        });

        document.getElementById('deviceType').addEventListener('change', (e) => {
            this.toggleDeviceTypeFields(e.target.value);
        });

        // Modal controls
        document.getElementById('closeDeviceModal').addEventListener('click', () => {
            this.hideDeviceModal();
        });

        document.getElementById('cancelDevice').addEventListener('click', () => {
            this.hideDeviceModal();
        });

        // Rule modal controls
        document.getElementById('closeRuleModal').addEventListener('click', () => {
            this.hideRuleModal();
        });

        document.getElementById('cancelRule').addEventListener('click', () => {
            this.hideRuleModal();
        });

        // Root password modal
        document.getElementById('confirmRootAuth').addEventListener('click', () => {
            this.handleRootAuth();
        });

        document.getElementById('cancelRootAuth').addEventListener('click', () => {
            this.hideRootPasswordModal();
        });

        // Identifiants (Version 4) : local et distant
        document.getElementById('copyInviteLink').addEventListener('click', () => this.copyInviteLink());

        // Version 5 : tous les changements d'identifiants partent de Parametres
        document.querySelectorAll('[data-cred-mode]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                this.openCredentialsModal(e.currentTarget.dataset.credMode);
            });
        });
        document.getElementById('credForm').addEventListener('submit', (e) => {
            e.preventDefault();
            this.submitCredentials();
        });
        document.getElementById('closeCredentials').addEventListener('click', () => this.hideCredentialsModal());
        document.getElementById('cancelCredentials').addEventListener('click', () => this.hideCredentialsModal());
        document.getElementById('cancelApWarning').addEventListener('click', () => {
            // Annuler : rien n'est envoye, rien n'est enregistre
            document.getElementById('apWarningModal').classList.remove('active');
            this.setCredMessage('Changement annulé : aucun réglage modifié.', 'text-warning');
        });
        document.getElementById('confirmApWarning').addEventListener('click', () => {
            document.getElementById('apWarningModal').classList.remove('active');
            this.sendCredentials();
        });

        // Close modals when clicking outside
        document.querySelectorAll('.modal').forEach(modal => {
            modal.addEventListener('click', (e) => {
                if (e.target === e.currentTarget) {
                    if (modal.id === 'wifiConfigModal') {
                        this.hideWifiConfigModal();
                    } else if (modal.id === 'credentialsModal') {
                        this.hideCredentialsModal();
                    } else {
                        modal.classList.remove('active');
                    }
                }
            });
        });
    }

    initTheme() {
        const savedTheme = localStorage.getItem('theme') || 'dark';
        document.documentElement.setAttribute('data-theme', savedTheme);
        
        const themeToggle = document.getElementById('themeToggle');
        if (savedTheme === 'dark') {
            themeToggle.classList.add('active');
        }
    }

    initServiceWorker() {
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.register('/sw.js')
                .then(registration => {
                    console.log('Service Worker registered:', registration);
                })
                .catch(error => {
                    console.log('Service Worker registration failed:', error);
                });
        }
    }

    async handleLogin() {
        if (this.remoteMode) {
            await this.handleRemoteLogin();
            return;
        }

        const username = document.getElementById('username').value;
        const password = document.getElementById('password').value;
        const errorDiv = document.getElementById('loginError');

        try {
            const response = await fetch('/login', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: `username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`
            });

            const data = await response.json();

            if (data.success) {
                localStorage.setItem('auth_token', 'authenticated');
                localStorage.setItem('current_user', data.user);
                this.currentUser = data.user;
                this.authenticated = true;
                if (data.setupRequired && !this.forceLocalMode) {
                    window.location.replace('/setup');
                    return;
                }
                this.showMainApp();
                this.startDataUpdates();
                errorDiv.textContent = '';
            } else {
                errorDiv.textContent = data.error || 'Erreur de connexion';
            }
        } catch (error) {
            console.error('Login error:', error);
            errorDiv.textContent = 'Erreur de connexion au serveur';
        }
    }

    handleLogout() {
        if (this.remoteMode) {
            if (this.remoteClient) {
                this.remoteClient.end(true);
                this.remoteClient = null;
            }
            this.remoteSigningKeyCache = null;
            this.remoteDeviceOnline = false;
            this.setRemoteStatus('Déconnecté', 'offline');
        } else {
            fetch('/logout', { method: 'POST' }).catch(() => {});
        }
        localStorage.removeItem('auth_token');
        localStorage.removeItem('current_user');
        this.authenticated = false;
        this.currentUser = '';
        this.stopDataUpdates();
        this.hideWifiBanner();
        this.showLoginScreen();
        this.hideProfileModal();
    }

    showMainApp() {
        document.getElementById('loginScreen').classList.add('hidden');
        document.getElementById('mainApp').classList.remove('hidden');
        this.updateProfile();
        this.loadDevices();
        if (!this.remoteMode) {
            this.syncTime(); // Synchroniser l'heure après connexion
            this.refreshWifiConnectionSummary();
        }
    }

    showLoginScreen() {
        document.getElementById('loginScreen').classList.remove('hidden');
        document.getElementById('mainApp').classList.add('hidden');
        document.getElementById('username').value = '';
        document.getElementById('password').value = '';
    }

    showSection(sectionName) {
        // Hide all sections
        document.querySelectorAll('.section').forEach(section => {
            section.classList.remove('active');
        });

        // Show selected section
        document.getElementById(sectionName + 'Section').classList.add('active');

        // Update navigation
        document.querySelectorAll('.nav-btn').forEach(btn => {
            btn.classList.remove('active');
        });
        document.querySelector(`[data-section="${sectionName}"]`).classList.add('active');

        // Load section-specific data
        if (this.remoteMode) {
            if (sectionName === 'home' || sectionName === 'devices') {
                this.updateDeviceCards();
            } else if (sectionName === 'settings') {
                this.refreshRemoteInfo();
                this.setRemoteStatus(
                    this.remoteClient && this.remoteClient.connected ? 'Serveur connecté' : 'Déconnecté',
                    this.remoteClient && this.remoteClient.connected ? 'online' : 'offline'
                );
            }
        } else if (sectionName === 'home') {
            this.updateDeviceCards();
        } else if (sectionName === 'devices') {
            this.loadDevicesManagement();
        } else if (sectionName === 'settings') {
            this.updateSystemStats();
            this.refreshWifiConnectionSummary();
        }
    }

    switchTab(tabName) {
        this.activeTab = tabName;
        
        // Update tab buttons
        document.querySelectorAll('.tab-btn').forEach(btn => {
            btn.classList.remove('active');
        });
        document.querySelector(`[data-tab="${tabName}"]`).classList.add('active');
        
        // Update tab content
        document.querySelectorAll('.tab-content').forEach(content => {
            content.classList.remove('active');
        });
        document.getElementById(tabName + 'Tab').classList.add('active');
        
        // Load tab-specific data
        if (tabName === 'devices') {
            this.loadDevicesManagement();
        } else if (tabName === 'rules') {
            this.loadRulesManagement();
        }
    }

    showProfileModal() {
        document.getElementById('profileModal').classList.add('active');
    }

    hideProfileModal() {
        document.getElementById('profileModal').classList.remove('active');
    }

    updateProfile() {
        document.getElementById('profileName').textContent = this.currentUser;
        document.getElementById('profileRole').textContent = 'Propriétaire';
    }

    toggleTheme() {
        const currentTheme = document.documentElement.getAttribute('data-theme');
        const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
        
        document.documentElement.setAttribute('data-theme', newTheme);
        localStorage.setItem('theme', newTheme);
        
        const themeToggle = document.getElementById('themeToggle');
        if (newTheme === 'dark') {
            themeToggle.classList.add('active');
        } else {
            themeToggle.classList.remove('active');
        }
    }

    toggleNotifications() {
        const toggle = document.getElementById('notificationToggle');
        toggle.classList.toggle('active');
        
        const enabled = toggle.classList.contains('active');
        localStorage.setItem('notifications_enabled', enabled);
        
        if (enabled && 'Notification' in window) {
            Notification.requestPermission();
        }
    }

    async loadDevices() {
        try {
            const config = await this.getEditableConfig();
            const previousSensors = new Map(this.sensors);
            const previousActuators = new Map(this.actuators);
            this.sensors.clear();
            this.actuators.clear();
            this.rules.clear();

            config.devices.forEach(device => {
                if (device.type === 'sensor') {
                    const previous = previousSensors.get(device.id);
                    this.sensors.set(device.id, Object.assign({}, device, previous && previous.lastReading
                        ? { lastReading: previous.lastReading } : {}));
                } else if (device.type === 'actuator') {
                    const previous = previousActuators.get(device.id);
                    this.actuators.set(device.id, Object.assign({}, device,
                        previous ? { state: previous.state } : {}));
                }
            });
            config.rules.forEach(rule => this.rules.set(rule.id, rule));
            this.updateDeviceCards();
            if (this.activeTab === 'devices' && document.getElementById('devicesSection').classList.contains('active')) {
                this.loadDevicesManagement();
            } else if (this.activeTab === 'rules' && document.getElementById('devicesSection').classList.contains('active')) {
                this.loadRulesManagement();
            }
        } catch (error) {
            console.error('Error loading devices:', error);
            if (this.remoteMode) this.showInternalNotification('Chargement de la configuration impossible : ' + error.message);
        }
    }

    async getEditableConfig() {
        if (this.remoteMode) {
            return this.requestRemoteConfig('get');
        }
        const response = await fetch('/api/config', { cache: 'no-store' });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const config = await response.json();
        if (!Array.isArray(config.devices) || !Array.isArray(config.rules)) {
            throw new Error('Configuration reçue invalide.');
        }
        return config;
    }

    async saveEditableConfig(config) {
        if (this.remoteMode) {
            return this.requestRemoteConfig('set', config);
        }
        const response = await fetch('/api/config', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-Root-Password': this.rootPassword,
            },
            body: JSON.stringify(config)
        });
        const result = await response.json();
        if (!response.ok || !result.success) {
            throw new Error(result.error || 'Sauvegarde de la configuration refusée.');
        }
        return config;
    }

    async updateSensorData() {
        try {
            const response = await fetch('/api/sensors');
            const data = await response.json();
            
            console.log('Received sensor data:', data);
            
            // Marquer tous les capteurs comme déconnectés au début
            const receivedSensorIds = new Set();
            
            if (data.sensors && Array.isArray(data.sensors)) {
                data.sensors.forEach(sensorData => {
                    receivedSensorIds.add(sensorData.id);
                    this.updateSensorReading(sensorData);
                });
            }
            
            // Marquer les capteurs qui n'ont pas envoyé de données comme déconnectés
            this.sensors.forEach((sensor, sensorId) => {
                if (!receivedSensorIds.has(sensorId)) {
                    // Capteur déconnecté - créer une lecture invalide
                    const disconnectedReading = {
                        id: sensorId,
                        type: sensor.sensor_type,
                        connected: false,
                        timestamp: Date.now(),
                        error: "Sensor disconnected"
                    };
                    this.updateSensorReading(disconnectedReading);
                }
            });
        } catch (error) {
            console.error('Error updating sensor data:', error);
            // En cas d'erreur réseau, marquer tous les capteurs comme déconnectés
            this.sensors.forEach((sensor, sensorId) => {
                const errorReading = {
                    id: sensorId,
                    type: sensor.sensor_type,
                    isValid: false,
                    timestamp: Date.now()
                };
                this.updateSensorReading(errorReading);
            });
        }
    }

    async updateActuatorData() {
        try {
            const response = await fetch('/api/actuators', { cache: 'no-store' });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const data = await response.json();
            if (!Array.isArray(data.actuators)) return;

            data.actuators.forEach(actuatorData => {
                const actuator = this.actuators.get(actuatorData.id);
                if (!actuator) return;
                actuator.state = actuatorData.state === true;
                this.updateActuatorCard(actuatorData.id, actuator.state);
            });
        } catch (error) {
            console.error('Error updating actuator states:', error);
        }
    }

    updateSensorReading(sensorData) {
        const sensor = this.sensors.get(sensorData.id);
        if (!sensor) return;

        // Update sensor data in memory
        sensor.lastReading = sensorData;
        sensor.timestamp = sensorData.timestamp;
        sensor.connected = sensorData.connected !== false; // Par défaut connecté si pas spécifié

        // Update UI if device card exists
        document.querySelectorAll('.device-card[data-device-id]').forEach(deviceCard => {
            if (deviceCard.dataset.deviceId === sensorData.id) {
                this.updateDeviceCardData(deviceCard, sensorData);
            }
        });

        // Check for alerts only if sensor is connected and data is valid
        if (sensor.connected && sensorData.connected !== false) {
            this.checkSensorAlerts(sensorData);
        }
    }

    updateDeviceCards() {
        const containers = [document.getElementById('deviceCards')];
        if (this.remoteMode) {
            containers.push(document.getElementById('remoteDeviceCards'));
        }

        containers.forEach(container => {
            container.innerHTML = '';
            if (this.remoteMode && this.sensors.size === 0 && this.actuators.size === 0) {
                const waiting = document.createElement('p');
                waiting.className = 'hint';
                waiting.textContent = 'En attente des données de la carte…';
                container.appendChild(waiting);
            }
            this.sensors.forEach(sensor => {
                const card = this.createSensorCard(sensor);
                container.appendChild(card);
                if (sensor.lastReading) {
                    this.updateDeviceCardData(card, sensor.lastReading);
                }
            });
            this.actuators.forEach(actuator => {
                container.appendChild(this.createActuatorCard(actuator));
            });
        });
    }

    escapeHtml(value) {
        return String(value === undefined || value === null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    createSensorCard(device) {
        const card = document.createElement('div');
        card.className = 'device-card';
        card.setAttribute('data-device-id', device.id);

        const deviceId = this.escapeHtml(device.id);
        const deviceName = this.escapeHtml(device.name || device.id);
        const icon = this.getDeviceIcon(device.sensor_type);
        const statusClass = device.enabled ? 'online' : 'offline';

        card.innerHTML = `
            <div class="device-card-header">
                <h3>${deviceName}</h3>
                <div class="device-icon">${icon}</div>
            </div>
            <div class="device-status">
                <div class="status-indicator ${statusClass}"></div>
                <span>${device.enabled ? 'En ligne' : 'Hors ligne'}</span>
            </div>
            <div class="device-data">
                <div class="device-value" id="value-${deviceId}">--</div>
                <div class="device-unit" id="unit-${deviceId}">Lecture en cours...</div>
            </div>
        `;
        return card;
    }

    createActuatorCard(device) {
        const card = document.createElement('div');
        card.className = 'device-card';
        card.setAttribute('data-device-id', device.id);

        const deviceId = this.escapeHtml(device.id);
        const deviceName = this.escapeHtml(device.name || device.id);
        const icon = this.getDeviceIcon(device.actuator_type);
        const statusClass = device.enabled ? 'online' : 'offline';
        const toggleClass = device.state ? 'active' : '';
        const dangerClass = device.actuator_type === 'BUZZER' ? 'danger' : '';

        card.innerHTML = `
            <div class="device-card-header">
                <h3>${deviceName}</h3>
                <div class="device-icon">${icon}</div>
            </div>
            <div class="device-status">
                <div class="status-indicator ${statusClass}"></div>
                <span>${device.enabled ? 'En ligne' : 'Hors ligne'}</span>
            </div>
            <div class="device-data">
                <div class="device-value">${device.state ? 'ACTIVÉ' : 'DÉSACTIVÉ'}</div>
            </div>
            <div class="device-controls">
                <button class="actuator-toggle ${toggleClass} ${dangerClass}" 
                        data-device-id="${deviceId}">
                    <div class="toggle-indicator">
                        ${device.state ? '●' : '○'}
                    </div>
                </button>
                <span class="toggle-label">${device.state ? 'ON' : 'OFF'}</span>
            </div>
        `;

        const toggle = card.querySelector('.actuator-toggle');
        toggle.disabled = this.remoteMode && !this.remoteDeviceOnline;
        toggle.addEventListener('click', () => this.toggleActuator(String(device.id)));

        return card;
    }

    updateDeviceCardData(card, sensorData) {
        const valueElement = card.querySelector('.device-value');
        const unitElement = card.querySelector('.device-unit');

        if (!valueElement) return;

        // Vérifier l'état de connexion du capteur
        if (sensorData.connected === false || sensorData.error) {
            // Capteur déconnecté - afficher erreur
            valueElement.textContent = '--';
            unitElement.textContent = sensorData.error || 'Capteur déconnecté';
            this.updateDeviceStatus(card, 'error');
            return;
        }

        // Vérifier les données selon le type de capteur
        const sensorType = sensorData.type || sensorData.sensor_type;
        
        switch (sensorType) {
            case 'DHT11':
                if (sensorData.temperature !== undefined && sensorData.humidity !== undefined) {
                    valueElement.textContent = `${sensorData.temperature.toFixed(1)}°C`;
                    unitElement.textContent = `Humidité: ${sensorData.humidity.toFixed(1)}%`;
                    this.updateDeviceStatus(card, 'online');
                } else {
                    valueElement.textContent = '--';
                    unitElement.textContent = 'Données invalides';
                    this.updateDeviceStatus(card, 'warning');
                }
                break;
            case 'MQ2':
                if (sensorData.gas !== undefined) {
                    valueElement.textContent = sensorData.gas.toFixed(0);
                    unitElement.textContent = 'ppm (gaz)';
                    this.updateDeviceStatus(card, sensorData.gas > 400 ? 'danger' : 'online');
                } else {
                    valueElement.textContent = '--';
                    unitElement.textContent = 'Données invalides';
                    this.updateDeviceStatus(card, 'warning');
                }
                break;
            case 'ASC':
                if (sensorData.current !== undefined) {
                    valueElement.textContent = sensorData.current.toFixed(2);
                    unitElement.textContent = 'A (courant)';
                    this.updateDeviceStatus(card, 'online');
                } else {
                    valueElement.textContent = '--';
                    unitElement.textContent = 'Données invalides';
                    this.updateDeviceStatus(card, 'warning');
                }
                break;
            case 'LDR':
                if (sensorData.light !== undefined) {
                    valueElement.textContent = sensorData.light.toFixed(0);
                    unitElement.textContent = 'lux (luminosité)';
                    this.updateDeviceStatus(card, 'online');
                } else {
                    valueElement.textContent = '--';
                    unitElement.textContent = 'Données invalides';
                    this.updateDeviceStatus(card, 'warning');
                }
                break;
            case 'PIR':
                if (sensorData.motion !== undefined) {
                    valueElement.textContent = sensorData.motion ? 'MOUVEMENT' : 'AUCUN';
                    unitElement.textContent = 'Détection';
                    this.updateDeviceStatus(card, sensorData.motion ? 'active' : 'online');
                } else {
                    valueElement.textContent = '--';
                    unitElement.textContent = 'Données invalides';
                    this.updateDeviceStatus(card, 'warning');
                }
                break;
            case 'BUTTON':
                if (sensorData.pressed !== undefined) {
                    valueElement.textContent = sensorData.pressed ? 'PRESSÉ' : 'RELÂCHÉ';
                    unitElement.textContent = 'État du bouton';
                    this.updateDeviceStatus(card, sensorData.pressed ? 'active' : 'online');
                } else {
                    valueElement.textContent = '--';
                    unitElement.textContent = 'Données invalides';
                    this.updateDeviceStatus(card, 'warning');
                }
                break;
            default:
                valueElement.textContent = '--';
                unitElement.textContent = 'Type inconnu';
                this.updateDeviceStatus(card, 'warning');
        }
    }

    updateDeviceStatus(card, status) {
        const indicator = card.querySelector('.status-indicator');
        indicator.className = `status-indicator ${status}`;
    }

    async toggleActuator(actuatorId) {
        if (this.remoteMode) {
            if (!this.remoteClient || !this.remoteClient.connected || !this.remoteDeviceOnline) {
                this.showInternalNotification('La carte est hors ligne : commande non envoyée.');
                return;
            }
            this.remoteClient.publish(
                this.remoteBase + '/cmd',
                JSON.stringify({ id: actuatorId, action: 'toggle' }),
                { qos: 1 },
                (error) => {
                    if (error) {
                        this.showInternalNotification('Commande non envoyée : ' + error.message);
                    }
                }
            );
            return;
        }

        try {
            const response = await fetch('/api/actuators', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: `id=${encodeURIComponent(actuatorId)}&action=toggle`
            });

            const data = await response.json();
            if (data.success) {
                // Update actuator state in memory
                const actuator = this.actuators.get(actuatorId);
                if (actuator) {
                    actuator.state = data.state;
                    this.updateActuatorCard(actuatorId, data.state);
                }
            }
        } catch (error) {
            console.error('Error toggling actuator:', error);
        }
    }

    updateActuatorCard(actuatorId, state) {
        document.querySelectorAll('.device-card[data-device-id]').forEach(card => {
            if (card.dataset.deviceId !== actuatorId) return;
            const toggle = card.querySelector('.actuator-toggle');
            if (!toggle) return;
            const valueElement = card.querySelector('.device-value');
            const labelElement = card.querySelector('.toggle-label');
            const indicator = toggle.querySelector('.toggle-indicator');
            toggle.disabled = this.remoteMode && !this.remoteDeviceOnline;

            if (state) {
                toggle.classList.add('active');
                valueElement.textContent = 'ACTIVÉ';
                labelElement.textContent = 'ON';
                indicator.textContent = '●';
            } else {
                toggle.classList.remove('active');
                valueElement.textContent = 'DÉSACTIVÉ';
                labelElement.textContent = 'OFF';
                indicator.textContent = '○';
            }
        });
    }

    checkSensorAlerts(reading) {
        if (reading.type === 'MQ2' && reading.gas > 400) {
            this.showNotification('Alerte Gaz', 'Niveau critique détecté!');
        } else if (reading.type === 'BUTTON' && reading.pressed) {
            this.showNotification('Urgence', 'Bouton d\'alarme pressé!');
        } else if (reading.type === 'DHT11' && reading.temperature > 35) {
            this.showNotification('Température', 'Température élevée détectée');
        }
    }

    showNotification(title, body) {
        const notificationsEnabled = localStorage.getItem('notifications_enabled') === 'true';
        
        // Vibrer le téléphone si supporté
        if ('vibrate' in navigator) {
            navigator.vibrate([200, 100, 200]); // Pattern de vibration
        }
        
        // Jouer un son d'alerte
        this.playNotificationSound();
        
        if (notificationsEnabled && 'Notification' in window && Notification.permission === 'granted') {
            new Notification(title, {
                body: body,
                icon: '/icon-192.png',
                badge: '/icon-192.png',
                vibrate: [200, 100, 200],
                requireInteraction: true // Notification persistante
            });
        }
        
        // Afficher aussi une notification interne
        this.showInternalNotification(title + ': ' + body);
    }

    playNotificationSound() {
        // Créer un son d'alerte synthétique
        try {
            const audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const oscillator = audioContext.createOscillator();
            const gainNode = audioContext.createGain();
            
            oscillator.connect(gainNode);
            gainNode.connect(audioContext.destination);
            
            // Configuration du son d'alerte
            oscillator.frequency.setValueAtTime(800, audioContext.currentTime);
            oscillator.frequency.setValueAtTime(600, audioContext.currentTime + 0.1);
            oscillator.frequency.setValueAtTime(800, audioContext.currentTime + 0.2);
            
            gainNode.gain.setValueAtTime(0.3, audioContext.currentTime);
            gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.3);
            
            oscillator.start(audioContext.currentTime);
            oscillator.stop(audioContext.currentTime + 0.3);
        } catch (error) {
            console.log('Audio not supported:', error);
        }
    }

    showInternalNotification(message) {
        const notification = document.createElement('div');
        notification.className = 'internal-notification';
        notification.textContent = message;
        notification.style.cssText = `
            position: fixed;
            top: 20px;
            right: 20px;
            background: var(--danger);
            color: white;
            padding: 16px;
            border-radius: 8px;
            z-index: 1001;
            animation: slideIn 0.3s ease;
        `;
        
        document.body.appendChild(notification);
        
        setTimeout(() => {
            notification.style.animation = 'slideOut 0.3s ease';
            setTimeout(() => notification.remove(), 300);
        }, 3000);
    }

    // Device Management Functions
    showAddDeviceModal() {
        this.currentEditingDevice = null;
        document.getElementById('deviceModalTitle').textContent = 'Ajouter un appareil';
        this.resetDeviceForm();
        document.getElementById('deviceModal').classList.add('active');
    }

    showEditDeviceModal(deviceId) {
        this.currentEditingDevice = deviceId;
        document.getElementById('deviceModalTitle').textContent = 'Modifier l\'appareil';
        
        const device = this.sensors.get(deviceId) || this.actuators.get(deviceId);
        if (device) {
            this.populateDeviceForm(device);
        }
        
        document.getElementById('deviceModal').classList.add('active');
    }

    hideDeviceModal() {
        document.getElementById('deviceModal').classList.remove('active');
        this.resetDeviceForm();
    }

    resetDeviceForm() {
        document.getElementById('deviceForm').reset();
        document.getElementById('deviceEnabled').checked = true;
        this.toggleDeviceTypeFields('');
    }

    populateDeviceForm(device) {
        document.getElementById('deviceName').value = device.name;
        document.getElementById('deviceType').value = device.type;
        document.getElementById('devicePin').value = device.pin;
        document.getElementById('deviceEnabled').checked = device.enabled;
        
        if (device.type === 'sensor') {
            document.getElementById('sensorType').value = device.sensor_type;
            document.getElementById('readInterval').value = device.read_interval;
        } else {
            document.getElementById('actuatorType').value = device.actuator_type;
        }
        
        this.toggleDeviceTypeFields(device.type);
    }

    toggleDeviceTypeFields(type) {
        const sensorGroup = document.getElementById('sensorTypeGroup');
        const actuatorGroup = document.getElementById('actuatorTypeGroup');
        const intervalGroup = document.getElementById('readIntervalGroup');
        
        if (type === 'sensor') {
            sensorGroup.style.display = 'block';
            actuatorGroup.style.display = 'none';
            intervalGroup.style.display = 'block';
            document.getElementById('sensorType').required = true;
            document.getElementById('actuatorType').required = false;
        } else if (type === 'actuator') {
            sensorGroup.style.display = 'none';
            actuatorGroup.style.display = 'block';
            intervalGroup.style.display = 'none';
            document.getElementById('sensorType').required = false;
            document.getElementById('actuatorType').required = true;
        } else {
            sensorGroup.style.display = 'none';
            actuatorGroup.style.display = 'none';
            intervalGroup.style.display = 'none';
            document.getElementById('sensorType').required = false;
            document.getElementById('actuatorType').required = false;
        }
    }

    handleDeviceSubmit() {
        this.authorizePendingAction('save_device');
    }

    async saveDevice() {
        const formData = new FormData(document.getElementById('deviceForm'));
        const deviceData = {
            id: this.currentEditingDevice || 'device_' + Date.now(),
            name: document.getElementById('deviceName').value,
            type: document.getElementById('deviceType').value,
            pin: parseInt(document.getElementById('devicePin').value),
            enabled: document.getElementById('deviceEnabled').checked
        };

        if (deviceData.type === 'sensor') {
            deviceData.sensor_type = document.getElementById('sensorType').value;
            deviceData.read_interval = parseInt(document.getElementById('readInterval').value);
        } else {
            deviceData.actuator_type = document.getElementById('actuatorType').value;
            deviceData.state = false;
        }

        try {
            const config = await this.getEditableConfig();
            
            // Update or add device
            const deviceIndex = config.devices.findIndex(d => d.id === deviceData.id);
            if (deviceIndex >= 0) {
                config.devices[deviceIndex] = deviceData;
            } else {
                config.devices.push(deviceData);
            }
            
            await this.saveEditableConfig(config);
            this.hideDeviceModal();
            await this.loadDevices();
            this.showInternalNotification('Appareil sauvegardé avec succès');
        } catch (error) {
            console.error('Error saving device:', error);
            alert('Erreur lors de la sauvegarde : ' + error.message);
        }
    }

    deleteDevice(deviceId) {
        this.currentEditingDevice = deviceId;
        this.authorizePendingAction('delete_device');
    }

    async performDeleteDevice() {
        try {
            const config = await this.getEditableConfig();
            
            config.devices = config.devices.filter(d => d.id !== this.currentEditingDevice);
            await this.saveEditableConfig(config);
            await this.loadDevices();
            this.showInternalNotification('Appareil supprimé avec succès');
        } catch (error) {
            console.error('Error deleting device:', error);
            alert('Erreur lors de la suppression : ' + error.message);
        }
    }

    showRootPasswordModal() {
        document.getElementById('rootPasswordModal').classList.add('active');
        document.getElementById('rootPassword').focus();
    }

    hideRootPasswordModal() {
        document.getElementById('rootPasswordModal').classList.remove('active');
        document.getElementById('rootPassword').value = '';
        document.getElementById('rootPasswordError').textContent = '';
    }

    async handleRootAuth() {
        const password = document.getElementById('rootPassword').value;
        
        if (!password) {
            document.getElementById('rootPasswordError').textContent = 'Mot de passe requis';
            return;
        }

        this.rootPassword = password;
        this.hideRootPasswordModal();

        await this.executePendingAction();
    }

    authorizePendingAction(action) {
        // Le mot de passe administrateur est demande en local ET a distance :
        // a distance, il sert a signer la demande (il n'est jamais envoye au broker).
        this.pendingAction = action;
        this.showRootPasswordModal();
    }

    async executePendingAction() {
        if (this.pendingAction === 'save_device') {
            await this.saveDevice();
        } else if (this.pendingAction === 'delete_device') {
            await this.performDeleteDevice();
        } else if (this.pendingAction === 'save_rule') {
            await this.saveRule();
        } else if (this.pendingAction === 'delete_rule') {
            await this.performDeleteRule();
        }
        
        this.pendingAction = null;
        this.rootPassword = null;
    }

    loadDevicesManagement() {
        const devicesList = document.getElementById('devicesList');
        devicesList.innerHTML = '';

        // Combine sensors and actuators
        const allDevices = [...this.sensors.values(), ...this.actuators.values()];

        allDevices.forEach(device => {
            const deviceItem = document.createElement('div');
            deviceItem.className = 'device-item';
            
            const deviceType = device.sensor_type || device.actuator_type;
            const pinInfo = `Pin: ${device.pin}`;
            const statusInfo = device.enabled ? 'Activé' : 'Désactivé';
            
            deviceItem.innerHTML = `
                <div class="device-info">
                    <h4>${this.escapeHtml(device.name)}</h4>
                    <p>${this.escapeHtml(deviceType)} - ${this.escapeHtml(pinInfo)} - ${statusInfo}</p>
                </div>
                <div class="device-actions">
                    <button class="btn btn-secondary" data-action="edit">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
                            <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
                        </svg>
                    </button>
                    <button class="btn btn-danger" data-action="delete">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="3,6 5,6 21,6"/>
                            <path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
                        </svg>
                    </button>
                </div>
            `;
            
            // Ecouteurs JS plutot que onclick="...": un id ne peut plus injecter de code
            deviceItem.querySelector('[data-action="edit"]')
                .addEventListener('click', () => this.showEditDeviceModal(device.id));
            deviceItem.querySelector('[data-action="delete"]')
                .addEventListener('click', () => this.deleteDevice(device.id));
            devicesList.appendChild(deviceItem);
        });
    }

    updateSystemStats() {
        fetch('/api/system')
            .then(response => response.json())
            .then(data => {
                console.log('System stats received:', data); // Debug
                document.getElementById('freeMemory').textContent = 
                    data.freeHeap ? Math.round(data.freeHeap / 1024) + ' KB' : '--';
                document.getElementById('cpuTemp').textContent = 
                    data.cpuTemp ? Math.round(data.cpuTemp) + '°C' : '--';

                
                // Nouveaux éléments si disponibles
                if (document.getElementById('currentTime')) {
                    document.getElementById('currentTime').textContent = 
                        data.currentTime ? this.formatTime(data.currentTime) : '--';
                }
                if (document.getElementById('totalHeap')) {
                    document.getElementById('totalHeap').textContent = 
                        data.totalHeap ? Math.round(data.totalHeap / 1024) + ' KB' : '--';
                }
                if (document.getElementById('wifiClients')) {
                    document.getElementById('wifiClients').textContent = 
                        data.wifiClients !== undefined ? data.wifiClients : '--';
                }
                if (document.getElementById('chipModel')) {
                    document.getElementById('chipModel').textContent = 
                        data.chipModel || '--';
                }
                this.renderSettingsInfo(data);
            })
            .catch(() => {
                document.getElementById('freeMemory').textContent = '--';
                document.getElementById('cpuTemp').textContent = '--';
            });
    }

    
    formatTime(timestamp) {
        const date = new Date(timestamp * 1000);
        return date.toLocaleTimeString('fr-FR', { 
            hour: '2-digit', 
            minute: '2-digit',
            second: '2-digit'
        });
    }

    // Version 5 : remplit les cartes de Parametres (identifiants, Wi-Fi de la carte, Wi-Fi maison).
    // Les valeurs viennent de /api/system (local) ou de la reponse "get" MQTT (distant).
    // Toujours inserees avec textContent : un nom de Wi-Fi ne peut pas injecter de HTML.
    renderSettingsInfo(info) {
        info = info || {};
        this.settingsInfo = Object.assign({}, this.settingsInfo, info);
        const i = this.settingsInfo;
        const set = (id, value) => {
            const el = document.getElementById(id);
            if (el) el.textContent = (value === undefined || value === null || value === '') ? '--' : String(value);
        };
        set('infoUsername', i.username);
        set('infoApSsid', i.apSsid);
        if (i.apIp) set('infoApUrl', 'http://' + i.apIp);
        set('wifiClients', i.wifiClients);
        set('infoWifiSsid', i.wifiSsid ? i.wifiSsid : 'Aucun (non configuré)');

        let state;
        let cls = '';
        if (this.remoteMode) {
            if (this.remoteDeviceOnline) { state = 'Connecté (la carte est en ligne)'; cls = 'text-success'; }
            else { state = 'Inconnu : la carte est hors ligne'; cls = 'text-danger'; }
        } else if (!i.wifiSsid || i.wifiState === 'disabled') {
            state = 'Non configuré';
        } else if (i.wifiState === 'connected' || i.wifiStaConnected) {
            state = 'Connecté'; cls = 'text-success';
        } else if (i.wifiState === 'not_found') {
            state = 'Introuvable : vérifiez le nom, le mot de passe et la box'; cls = 'text-danger';
        } else {
            state = 'Connexion en cours…'; cls = 'text-warning';
        }
        const stateEl = document.getElementById('infoWifiState');
        if (stateEl) {
            stateEl.textContent = state;
            stateEl.classList.remove('text-success', 'text-warning', 'text-danger');
            if (cls) stateEl.classList.add(cls);
        }
        set('infoWifiIp', i.wifiIp || (this.remoteMode ? '' : 'Pas encore attribuée'));
    }

    // Lien d'invitation : adresse de cette page + reglages du serveur (jamais le mot de passe)
    buildInviteLink(includeUser) {
        const params = new URLSearchParams();
        params.set('host', document.getElementById('brokerHost').value.trim());
        params.set('port', document.getElementById('brokerPort').value.trim());
        params.set('path', document.getElementById('brokerPath').value.trim());
        params.set('base', this.remoteBase || document.getElementById('brokerBase').value.trim());
        if (includeUser && this.currentUser) params.set('user', this.currentUser);
        return window.location.origin + window.location.pathname + '?mode=remote#' + params.toString();
    }

    async copyInviteLink() {
        const link = this.buildInviteLink(document.getElementById('inviteIncludeUser').checked);
        const out = document.getElementById('inviteLinkText');
        out.textContent = link;
        out.classList.remove('hidden');
        try {
            await navigator.clipboard.writeText(link);
            this.showInternalNotification('Lien copié. Envoyez le mot de passe MQTT séparément.');
        } catch (error) {
            this.showInternalNotification('Copiez le lien affiché sous le bouton.');
        }
    }

    // Distant : redemande les informations a la carte (reponse "get"), sans message d'erreur
    refreshRemoteInfo() {
        if (!this.remoteMode || !this.remoteClient || !this.remoteClient.connected) return;
        this.requestRemoteConfig('get').catch(() => {});
    }

    async refreshWifiConnectionSummary() {
        if (this.remoteMode) return;
        const remoteLink = document.getElementById('remoteAccessLink');
        try {
            const response = await fetch('/api/setup/status', { cache: 'no-store' });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const status = await response.json();
            const info = { wifiSsid: status.ssid || '', wifiIp: status.connected ? status.ip : '' };
            if (status.connected) info.wifiState = 'connected';
            else if (status.state === 'failed') info.wifiState = 'not_found';
            else if (!status.ssid) info.wifiState = 'disabled';
            else info.wifiState = 'searching';
            info.wifiStaConnected = !!status.connected;
            this.renderSettingsInfo(info);
            remoteLink.classList.toggle('hidden', !status.connected);
        } catch (error) {
            const stateEl = document.getElementById('infoWifiState');
            if (stateEl) stateEl.textContent = 'Indisponible (' + error.message + ')';
            remoteLink.classList.add('hidden');
        }
    }

    async openWifiConfigModal() {
        const message = document.getElementById('wifiConfigMessage');
        message.textContent = '';
        message.classList.remove('text-success', 'text-warning', 'text-danger');
        document.getElementById('wifiConfigModal').classList.add('active');
        try {
            const response = await fetch('/api/setup/status', { cache: 'no-store' });
            if (!response.ok) throw new Error('HTTP ' + response.status);
            const status = await response.json();
            document.getElementById('settingsWifiSsid').value = status.ssid || '';
        } catch (error) {
            message.textContent = 'Impossible de lire l’état Wi-Fi : ' + error.message;
            message.classList.add('text-danger');
        }
    }

    hideWifiConfigModal() {
        document.getElementById('wifiConfigModal').classList.remove('active');
        document.getElementById('settingsWifiPassword').value = '';
    }

    async saveWifiConfig() {
        const message = document.getElementById('wifiConfigMessage');
        const submit = document.getElementById('saveWifiConfig');
        const ssid = document.getElementById('settingsWifiSsid').value;
        const password = document.getElementById('settingsWifiPassword').value;
        submit.disabled = true;
        message.textContent = 'Enregistrement effectué. Vérification de la connexion…';
        message.classList.remove('text-success', 'text-danger');
        message.classList.add('text-warning');
        try {
            const response = await fetch('/api/setup/wifi', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({ ssid, password })
            });
            const result = await response.json();
            if (!response.ok || !result.success) {
                throw new Error(result.error || 'La configuration Wi-Fi a été refusée.');
            }

            const deadline = Date.now() + 35000;
            while (Date.now() < deadline) {
                const statusResponse = await fetch('/api/setup/status', { cache: 'no-store' });
                if (!statusResponse.ok) {
                    throw new Error('Lecture du statut impossible (HTTP ' + statusResponse.status + ').');
                }
                const status = await statusResponse.json();
                if (status.connected) {
                    this.hideWifiConfigModal();
                    await this.refreshWifiConnectionSummary();
                    this.showInternalNotification('Wi-Fi connecté. L’accès distant est prêt à être ouvert.');
                    return;
                }
                if (status.state === 'failed') {
                    throw new Error('Connexion Wi-Fi échouée. Vérifiez le nom du réseau et le mot de passe.');
                }
                message.textContent = 'Connexion au Wi-Fi en cours…';
                message.classList.add('text-warning');
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
            throw new Error('Délai dépassé. La carte reste accessible en local; vérifiez les identifiants et réessayez.');
        } catch (error) {
            message.textContent = error.message;
            message.classList.remove('text-warning', 'text-success');
            message.classList.add('text-danger');
            await this.refreshWifiConnectionSummary();
        } finally {
            submit.disabled = false;
        }
    }

    async syncTime() {
        try {
            const timestamp = Math.floor(Date.now() / 1000);
            const response = await fetch('/api/time', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: `timestamp=${timestamp}`
            });

            const data = await response.json();
            if (data.success) {
                console.log('Heure synchronisée avec l\'ESP32');
            }
        } catch (error) {
            console.error('Erreur de synchronisation temporelle:', error);
        }
    }

    formatUptime(milliseconds) {
        const seconds = Math.floor(milliseconds / 1000);
        const minutes = Math.floor(seconds / 60);
        const hours = Math.floor(minutes / 60);
        const days = Math.floor(hours / 24);

        if (days > 0) {
            return `${days}j ${hours % 24}h`;
        } else if (hours > 0) {
            return `${hours}h ${minutes % 60}m`;
        } else {
            return `${minutes}m ${seconds % 60}s`;
        }
    }

    getDeviceIcon(deviceType) {
        const icons = {
            'DHT11': '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 14.76V3.5a2.5 2.5 0 00-5 0v11.26a4.5 4.5 0 105 0z"/></svg>',
            'MQ2': '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M8.5 14.5A2.5 2.5 0 0011 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 11-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 002.5 2.5z"/></svg>',
            'ASC': '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23,6 13.5,15.5 8.5,10.5 1,18"/><polyline points="17,6 23,6 23,12"/></svg>',
            'LDR': '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>',
            'PIR': '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 01-1.92-2.56l2.33-8A2 2 0 016.5 2H20a2 2 0 011.92 2.56l-2.33 8A2 2 0 0117.83 14H16M9 18.12 7 22h10l-2-3.88"/></svg>',
            'BUTTON': '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="6" width="12" height="12" rx="2"/><circle cx="12" cy="12" r="2"/></svg>',
            'RELAY': '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 4v4h3l1 1v4l-1 1H6v4h4v-2h4v2h4v-4h-3l-1-1V8l1-1h3V4h-4v2h-4V4H6z"/><circle cx="12" cy="12" r="2"/></svg>',
            'BUZZER': '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 15h2a2 2 0 002-2V9a2 2 0 00-2-2h-2v8z"/><path d="M19.07 4.93a10 10 0 010 14.14"/><path d="M15.54 8.46a5 5 0 010 7.07"/><path d="M5 9v6l4-2V9l-4 2z"/></svg>'
        };
        
        return icons[deviceType] || icons['BUTTON'];
    }

    // ==================== RULES MANAGEMENT ====================
    
    showAddRuleModal() {
        this.currentEditingRule = null;
        document.getElementById('ruleModalTitle').textContent = 'Ajouter une règle';
        this.resetRuleForm();
        document.getElementById('ruleModal').classList.add('active');
    }

    showEditRuleModal(ruleId) {
        this.currentEditingRule = ruleId;
        document.getElementById('ruleModalTitle').textContent = 'Modifier la règle';
        
        const rule = this.rules.get(ruleId);
        if (rule) {
            this.populateRuleForm(rule);
        }
        
        document.getElementById('ruleModal').classList.add('active');
    }

    hideRuleModal() {
        document.getElementById('ruleModal').classList.remove('active');
        this.resetRuleForm();
    }

    resetRuleForm() {
        document.getElementById('ruleForm').reset();
        document.getElementById('ruleEnabled').checked = true;
        document.getElementById('conditionsList').innerHTML = '';
        document.getElementById('actionsList').innerHTML = '';
        this.updateRuleFormSections('');
        this.currentEditingRule = null;
    }

    populateRuleForm(rule) {
        // Remplir les champs de base
        document.getElementById('ruleName').value = rule.name;
        document.getElementById('triggerType').value = rule.trigger_type;
        document.getElementById('ruleEnabled').checked = rule.enabled;
        
        // Mettre à jour les sections selon le type de déclenchement
        this.updateRuleFormSections(rule.trigger_type);
        
        // Remplir les conditions
        if (rule.conditions && rule.conditions.length > 0) {
            document.getElementById('conditionsList').innerHTML = '';
            rule.conditions.forEach(condition => {
                this.addConditionFromData(condition);
            });
        }
        
        // Remplir les actions
        if (rule.actions && rule.actions.length > 0) {
            document.getElementById('actionsList').innerHTML = '';
            rule.actions.forEach(action => {
                this.addActionFromData(action);
            });
        }
        
        // Remplir l'horaire si applicable
        if (rule.trigger_type === 'schedule' && rule.schedule) {
            document.getElementById('startTime').value = rule.schedule.start_time || '';
            document.getElementById('endTime').value = rule.schedule.end_time || '';
            
            // Sélectionner les jours
            if (rule.schedule.days) {
                rule.schedule.days.forEach(day => {
                    const checkbox = Array.from(document.querySelectorAll('input[type="checkbox"]'))
                        .find((input) => input.value === day);
                    if (checkbox) checkbox.checked = true;
                });
            }
        }
    }

    updateRuleFormSections(triggerType) {
        const conditionsSection = document.getElementById('conditionsSection');
        const scheduleSection = document.getElementById('scheduleSection');
        const actionsSection = document.getElementById('actionsSection');
        
        // Hide all sections first
        conditionsSection.style.display = 'none';
        scheduleSection.style.display = 'none';
        actionsSection.style.display = 'none';
        
        if (triggerType === 'schedule') {
            scheduleSection.style.display = 'block';
            actionsSection.style.display = 'block';
        } else if (triggerType) {
            conditionsSection.style.display = 'block';
            actionsSection.style.display = 'block';
        }
    }

    addConditionField() {
        const conditionsList = document.getElementById('conditionsList');
        const conditionId = 'condition_' + Date.now();
        
        const conditionHtml = `
            <div class="condition-item" data-condition-id="${conditionId}">
                <div class="condition-row">
                    <div class="form-group">
                        <label>Capteur</label>
                        <select class="condition-sensor" required onchange="app.updateParameterOptions('${conditionId}')">
                            <option value="">Sélectionner...</option>
                            ${Array.from(this.sensors.values()).map(sensor => 
                                `<option value="${this.escapeHtml(sensor.id)}" data-type="${this.escapeHtml(sensor.sensor_type)}">${this.escapeHtml(sensor.name)}</option>`
                            ).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Paramètre</label>
                        <select class="condition-parameter" required>
                            <option value="">Choisir un capteur d'abord</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Opérateur</label>
                        <select class="condition-operator" required>
                            <option value="">Sélectionner...</option>
                            <option value=">">Supérieur à</option>
                            <option value="<">Inférieur à</option>
                            <option value="==">Égal à</option>
                            <option value=">=">Supérieur ou égal</option>
                            <option value="<=">Inférieur ou égal</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Valeur</label>
                        <input type="number" class="condition-value" step="0.1" required>
                    </div>
                    <div class="form-group">
                        <label>Logique</label>
                        <select class="condition-logic">
                            <option value="">Aucune</option>
                            <option value="AND">ET</option>
                            <option value="OR">OU</option>
                        </select>
                    </div>
                    <button type="button" class="remove-btn" onclick="app.removeCondition('${conditionId}')">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                    </button>
                </div>
            </div>
        `;
        
        conditionsList.insertAdjacentHTML('beforeend', conditionHtml);
    }

    addConditionFromData(condition) {
        const conditionsList = document.getElementById('conditionsList');
        const conditionId = 'condition_' + Date.now();
        
        const conditionHtml = `
            <div class="condition-item" data-condition-id="${conditionId}">
                <div class="condition-row">
                    <div class="form-group">
                        <label>Capteur</label>
                        <select class="condition-sensor" required onchange="app.updateParameterOptions('${conditionId}')">
                            <option value="">Sélectionner...</option>
                            ${Array.from(this.sensors.values()).map(sensor => 
                                `<option value="${this.escapeHtml(sensor.id)}" data-type="${this.escapeHtml(sensor.sensor_type)}" ${sensor.id === condition.sensor_id ? 'selected' : ''}>${this.escapeHtml(sensor.name)}</option>`
                            ).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Paramètre</label>
                        <select class="condition-parameter" required>
                            <option value="${this.escapeHtml(condition.parameter)}" selected>${this.escapeHtml(this.getParameterDisplayName(condition.parameter))}</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Opérateur</label>
                        <select class="condition-operator" required>
                            <option value="">Sélectionner...</option>
                            <option value=">" ${condition.operator === '>' ? 'selected' : ''}>Supérieur à</option>
                            <option value="<" ${condition.operator === '<' ? 'selected' : ''}>Inférieur à</option>
                            <option value="==" ${condition.operator === '==' ? 'selected' : ''}>Égal à</option>
                            <option value=">=" ${condition.operator === '>=' ? 'selected' : ''}>Supérieur ou égal</option>
                            <option value="<=" ${condition.operator === '<=' ? 'selected' : ''}>Inférieur ou égal</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Valeur</label>
                        <input type="number" class="condition-value" step="0.1" value="${this.escapeHtml(condition.value)}" required>
                    </div>
                    <div class="form-group">
                        <label>Logique</label>
                        <select class="condition-logic">
                            <option value="">Aucune</option>
                            <option value="AND" ${condition.logic === 'AND' ? 'selected' : ''}>ET</option>
                            <option value="OR" ${condition.logic === 'OR' ? 'selected' : ''}>OU</option>
                        </select>
                    </div>
                    <button type="button" class="remove-btn" onclick="app.removeCondition('${conditionId}')">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                    </button>
                </div>
            </div>
        `;
        
        conditionsList.insertAdjacentHTML('beforeend', conditionHtml);
        
        // Mettre à jour les paramètres après insertion
        this.updateParameterOptions(conditionId);
        
        // Resélectionner le bon paramètre
        const parameterSelect = document.querySelector(`[data-condition-id="${conditionId}"] .condition-parameter`);
        if (parameterSelect) {
            parameterSelect.value = condition.parameter;
        }
    }

    addActionField() {
        const actionsList = document.getElementById('actionsList');
        const actionId = 'action_' + Date.now();
        
        const actionHtml = `
            <div class="action-item" data-action-id="${actionId}">
                <div class="action-row">
                    <div class="form-group">
                        <label>Actionneur</label>
                        <select class="action-actuator" required>
                            <option value="">Sélectionner...</option>
                            ${Array.from(this.actuators.values()).map(actuator => 
                                `<option value="${this.escapeHtml(actuator.id)}">${this.escapeHtml(actuator.name)}</option>`
                            ).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Action</label>
                        <select class="action-type" required>
                            <option value="">Sélectionner...</option>
                            <option value="turn_on">Activer</option>
                            <option value="turn_off">Désactiver</option>
                            <option value="toggle">Basculer</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Durée (ms)</label>
                        <input type="number" class="action-duration" placeholder="Optionnel">
                    </div>
                    <button type="button" class="remove-btn" onclick="app.removeAction('${actionId}')">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                    </button>
                </div>
            </div>
        `;
        
        actionsList.insertAdjacentHTML('beforeend', actionHtml);
    }

    addActionFromData(action) {
        const actionsList = document.getElementById('actionsList');
        const actionId = 'action_' + Date.now();
        
        const actionHtml = `
            <div class="action-item" data-action-id="${actionId}">
                <div class="action-row">
                    <div class="form-group">
                        <label>Actionneur</label>
                        <select class="action-actuator" required>
                            <option value="">Sélectionner...</option>
                            ${Array.from(this.actuators.values()).map(actuator => 
                                `<option value="${this.escapeHtml(actuator.id)}" ${actuator.id === action.actuator_id ? 'selected' : ''}>${this.escapeHtml(actuator.name)}</option>`
                            ).join('')}
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Action</label>
                        <select class="action-type" required>
                            <option value="">Sélectionner...</option>
                            <option value="turn_on" ${action.action === 'turn_on' ? 'selected' : ''}>Activer</option>
                            <option value="turn_off" ${action.action === 'turn_off' ? 'selected' : ''}>Désactiver</option>
                            <option value="toggle" ${action.action === 'toggle' ? 'selected' : ''}>Basculer</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label>Durée (ms)</label>
                        <input type="number" class="action-duration" value="${this.escapeHtml(action.duration || '')}" placeholder="Optionnel">
                    </div>
                    <button type="button" class="remove-btn" onclick="app.removeAction('${actionId}')">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                    </button>
                </div>
            </div>
        `;
        
        actionsList.insertAdjacentHTML('beforeend', actionHtml);
    }

    removeCondition(conditionId) {
        const conditionElement = document.querySelector(`[data-condition-id="${conditionId}"]`);
        if (conditionElement) {
            conditionElement.remove();
        }
    }

    removeAction(actionId) {
        const actionElement = document.querySelector(`[data-action-id="${actionId}"]`);
        if (actionElement) {
            actionElement.remove();
        }
    }

    handleRuleSubmit() {
        this.authorizePendingAction('save_rule');
    }

    async saveRule() {
        const ruleName = document.getElementById('ruleName').value;
        const triggerType = document.getElementById('triggerType').value;
        const enabled = document.getElementById('ruleEnabled').checked;
        
        const ruleData = {
            id: this.currentEditingRule || 'rule_' + Date.now(),
            name: ruleName,
            enabled: enabled,
            trigger_type: triggerType
        };

        // Collect conditions
        const conditions = [];
        document.querySelectorAll('.condition-item').forEach(item => {
            const sensorId = item.querySelector('.condition-sensor').value;
            const parameter = item.querySelector('.condition-parameter').value;
            const operator = item.querySelector('.condition-operator').value;
            const value = parseFloat(item.querySelector('.condition-value').value);
            const logic = item.querySelector('.condition-logic').value;
            
            if (sensorId && parameter && operator && !isNaN(value)) {
                const condition = {
                    sensor_id: sensorId,
                    parameter: parameter,
                    operator: operator,
                    value: value
                };
                
                if (logic) {
                    condition.logic = logic;
                }
                
                conditions.push(condition);
            }
        });
        ruleData.conditions = conditions;

        // Collect actions
        const actions = [];
        document.querySelectorAll('.action-item').forEach(item => {
            const actuatorId = item.querySelector('.action-actuator').value;
            const actionType = item.querySelector('.action-type').value;
            const duration = parseInt(item.querySelector('.action-duration').value);
            
            if (actuatorId && actionType) {
                const action = {
                    actuator_id: actuatorId,
                    action: actionType
                };
                if (!isNaN(duration) && duration > 0) {
                    action.duration = duration;
                }
                actions.push(action);
            }
        });
        ruleData.actions = actions;

        // Collect schedule if applicable
        if (triggerType === 'schedule') {
            const startTime = document.getElementById('startTime').value;
            const endTime = document.getElementById('endTime').value;
            const days = [];
            document.querySelectorAll('.day-checkbox input:checked').forEach(checkbox => {
                days.push(checkbox.value);
            });
            
            ruleData.schedule = {
                start_time: startTime,
                end_time: endTime,
                days: days
            };
        }

        try {
            const config = await this.getEditableConfig();
            
            // Update or add rule
            const ruleIndex = config.rules.findIndex(r => r.id === ruleData.id);
            if (ruleIndex >= 0) {
                config.rules[ruleIndex] = ruleData;
            } else {
                config.rules.push(ruleData);
            }
            
            await this.saveEditableConfig(config);
            this.hideRuleModal();
            await this.loadDevices();
            this.showInternalNotification('Règle sauvegardée avec succès');
        } catch (error) {
            console.error('Error saving rule:', error);
            alert('Erreur lors de la sauvegarde : ' + error.message);
        }
    }

    deleteRule(ruleId) {
        this.currentEditingRule = ruleId;
        this.authorizePendingAction('delete_rule');
    }

    async performDeleteRule() {
        try {
            const config = await this.getEditableConfig();
            
            config.rules = config.rules.filter(r => r.id !== this.currentEditingRule);
            await this.saveEditableConfig(config);
            await this.loadDevices();
            this.showInternalNotification('Règle supprimée avec succès');
        } catch (error) {
            console.error('Error deleting rule:', error);
            alert('Erreur lors de la suppression : ' + error.message);
        }
    }

    updateParameterOptions(conditionId) {
        const conditionItem = document.querySelector(`[data-condition-id="${conditionId}"]`);
        const sensorSelect = conditionItem.querySelector('.condition-sensor');
        const parameterSelect = conditionItem.querySelector('.condition-parameter');
        
        const selectedOption = sensorSelect.options[sensorSelect.selectedIndex];
        const sensorType = selectedOption.dataset.type;
        
        parameterSelect.innerHTML = '';
        
        if (sensorType) {
            switch (sensorType) {
                case 'DHT11':
                    parameterSelect.innerHTML = `
                        <option value="temperature">Température</option>
                        <option value="humidity">Humidité</option>
                    `;
                    break;
                case 'MQ2':
                    parameterSelect.innerHTML = `<option value="gas">Gaz</option>`;
                    break;
                case 'ASC':
                    parameterSelect.innerHTML = `<option value="current">Courant</option>`;
                    break;
                case 'LDR':
                    parameterSelect.innerHTML = `<option value="light">Luminosité</option>`;
                    break;
                case 'PIR':
                    parameterSelect.innerHTML = `<option value="motion">Mouvement</option>`;
                    break;
                case 'BUTTON':
                    parameterSelect.innerHTML = `<option value="pressed">Appuyé</option>`;
                    break;
                default:
                    parameterSelect.innerHTML = `<option value="value">Valeur</option>`;
            }
        } else {
            parameterSelect.innerHTML = `<option value="">Choisir un capteur d'abord</option>`;
        }
    }

    getParameterDisplayName(parameter) {
        const displayNames = {
            'temperature': 'Température',
            'humidity': 'Humidité',
            'gas': 'Gaz',
            'current': 'Courant',
            'light': 'Luminosité',
            'motion': 'Mouvement',
            'pressed': 'Appuyé'
        };
        return displayNames[parameter] || parameter;
    }

    getSensorParameter(sensorId) {
        const sensor = this.sensors.get(sensorId);
        if (!sensor) return 'value';
        
        switch (sensor.sensor_type) {
            case 'DHT11': return 'temperature';
            case 'MQ2': return 'gas';
            case 'ASC': return 'current';
            case 'LDR': return 'light';
            case 'PIR': return 'motion';
            case 'BUTTON': return 'pressed';
            default: return 'value';
        }
    }

    loadRulesManagement() {
        const rulesList = document.getElementById('rulesList');
        rulesList.innerHTML = '';

        this.rules.forEach(rule => {
            const ruleItem = document.createElement('div');
            ruleItem.className = 'device-item';
            
            const triggerTypeText = this.getTriggerTypeText(rule.trigger_type);
            const statusText = rule.enabled ? 'Activée' : 'Désactivée';
            const conditionsCount = rule.conditions ? rule.conditions.length : 0;
            const actionsCount = rule.actions ? rule.actions.length : 0;
            
            ruleItem.innerHTML = `
                <div class="device-info">
                    <h4>${this.escapeHtml(rule.name)}</h4>
                    <p>${this.escapeHtml(triggerTypeText)} - ${conditionsCount} condition(s), ${actionsCount} action(s) - ${statusText}</p>
                </div>
                <div class="device-actions">
                    <button class="btn btn-secondary" data-action="edit">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
                            <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
                        </svg>
                    </button>
                    <button class="btn btn-danger" data-action="delete">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                            <polyline points="3,6 5,6 21,6"/>
                            <path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
                        </svg>
                    </button>
                </div>
            `;
            
            ruleItem.querySelector('[data-action="edit"]')
                .addEventListener('click', () => this.showEditRuleModal(rule.id));
            ruleItem.querySelector('[data-action="delete"]')
                .addEventListener('click', () => this.deleteRule(rule.id));
            rulesList.appendChild(ruleItem);
        });
    }

    getTriggerTypeText(triggerType) {
        const types = {
            'sensor_threshold': 'Seuil de capteur',
            'sensor_combination': 'Combinaison de capteurs',
            'schedule': 'Horaire programmé',
            'critical_event': 'Événement critique'
        };
        return types[triggerType] || triggerType;
    }

    // =====================================================================
    // Identifiants (Version 4) : formulaires communs au mode local et distant
    // =====================================================================
    byteLength(value) {
        return new TextEncoder().encode(String(value)).length;
    }

    hasControlChars(value) {
        return /[\u0000-\u001f\u007f]/.test(value);
    }

    toHex(bytes) {
        return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
    }

    // mode : 'username' | 'password' | 'root' | 'ap_name' | 'ap_pass'
    openCredentialsModal(mode) {
        this.credPending = null;
        document.querySelectorAll('#credForm input').forEach((input) => { input.value = ''; });
        this.setCredentialsMode(mode);
        document.getElementById('credentialsModal').classList.add('active');
        // Valeurs actuelles (jamais de mot de passe : la carte ne les renvoie pas)
        const fill = () => {
            const i = this.settingsInfo;
            const userInput = document.getElementById('credOldUsername');
            if (mode === 'username' && i.username && !userInput.value) userInput.value = i.username;
            const ssidInput = document.getElementById('credApSsid');
            if (mode === 'ap_name' && i.apSsid && !ssidInput.value) ssidInput.value = i.apSsid;
            this.setCredentialsMode(mode);  // textes avec les valeurs actuelles
        };
        fill();
        if (!this.remoteMode) {
            fetch('/api/system', { cache: 'no-store' })
                .then((r) => (r.ok ? r.json() : null))
                .then((data) => { if (data) { this.renderSettingsInfo(data); fill(); } })
                .catch(() => {});
        }
    }

    hideCredentialsModal() {
        document.getElementById('credentialsModal').classList.remove('active');
        document.getElementById('apWarningModal').classList.remove('active');
        document.querySelectorAll('#credForm input').forEach((input) => { input.value = ''; });
        this.credPending = null;
        this.setCredMessage('', '');
    }

    setCredMessage(text, cls) {
        const message = document.getElementById('credMessage');
        message.textContent = text;
        message.classList.remove('text-success', 'text-warning', 'text-danger');
        if (cls) message.classList.add(cls);
    }

    credFieldsFor(mode) {
        const admin = this.remoteMode ? ['adminPassword'] : [];
        if (mode === 'username') return ['oldUsername', 'currentPassword', 'newUsername'].concat(admin);
        if (mode === 'password') return ['currentPassword', 'newPassword', 'confirmPassword'].concat(admin);
        if (mode === 'root') return ['oldRoot', 'newPassword', 'confirmPassword'];
        if (mode === 'ap_name') return ['apSsid', 'adminPassword'];
        if (mode === 'ap_pass') {
            // Le nom actuel est connu : il n'est pas redemande. Sinon on le demande.
            return (this.settingsInfo.apSsid ? [] : ['apSsid'])
                .concat(['newPassword', 'confirmPassword', 'adminPassword']);
        }
        return ['apSsid', 'newPassword', 'confirmPassword', 'adminPassword'];
    }

    setCredentialsMode(mode) {
        this.credMode = mode;
        const fields = this.credFieldsFor(mode);
        document.querySelectorAll('[data-cred-field]').forEach((group) => {
            group.classList.toggle('hidden', !fields.includes(group.dataset.credField));
        });

        const L = CRED_LIMITS;
        const i = this.settingsInfo || {};
        const q = (v) => (v ? '« ' + v + ' »' : '');
        const relogin = this.remoteMode
            ? ' Les personnes connectées à l’interface locale devront se reconnecter.'
            : ' Vous serez ensuite déconnecté : reconnectez-vous avec les nouveaux identifiants.';
        const apRestart = ' La carte redémarre et les téléphones connectés à ce Wi-Fi sont déconnectés.';
        const texts = {
            username: ['Changer le nom d’utilisateur',
                'Nom actuel : ' + (q(i.username) || 'voir Paramètres') + '. Confirmez avec votre mot de passe de connexion, puis saisissez le nouveau nom (' +
                L.userMin + ' à ' + L.userMax + ' caractères). Le mot de passe ne change pas.' + relogin, ''],
            password: ['Changer le mot de passe de connexion',
                'Saisissez le mot de passe de connexion actuel, puis le nouveau deux fois. Le nom d’utilisateur ne change pas.' + relogin,
                `Nouveau mot de passe de connexion (${L.loginPwMin} à ${L.pwMax} caractères)`],
            root: ['Changer le mot de passe administrateur',
                'Ce mot de passe protège les appareils, les règles et le Wi-Fi de la carte. Saisissez l’actuel, puis le nouveau deux fois.' +
                (this.remoteMode ? ' Vous serez déconnecté de l’accès à distance.' : relogin),
                `Nouveau mot de passe administrateur (${L.rootPwMin} à ${L.pwMax} caractères)`],
            ap_name: ['Changer le nom du Wi-Fi de la carte',
                'Nom actuel : ' + (q(i.apSsid) || 'inconnu') + '. Le mot de passe de ce Wi-Fi ne change pas.' + apRestart, ''],
            ap_pass: ['Changer le mot de passe du Wi-Fi de la carte',
                (i.apSsid ? 'Réseau : ' + q(i.apSsid) + ' (le nom ne change pas). ' : '') +
                'Saisissez le nouveau mot de passe deux fois.' + apRestart,
                `Nouveau mot de passe du Wi-Fi de la carte (${L.apPwMin} à ${L.apPwMax} caractères)`],
            ap: ['Wi-Fi de la carte', 'Nouveau nom et nouveau mot de passe.' + apRestart,
                `Nouveau mot de passe du Wi-Fi de la carte (${L.apPwMin} à ${L.apPwMax} caractères)`]
        }[mode] || ['Identifiants', '', ''];
        document.getElementById('credModalTitle').textContent = texts[0];
        let intro = texts[1];
        if (this.remoteMode && (mode === 'username' || mode === 'password')) {
            intro += ' À distance, le mot de passe administrateur est aussi demandé pour signer la demande.';
        }
        document.getElementById('credIntro').textContent = intro;
        if (texts[2]) document.getElementById('credNewPasswordLabel').textContent = texts[2];
        const isAp = mode === 'ap' || mode === 'ap_name' || mode === 'ap_pass';
        const maxLen = isAp ? L.apPwMax : L.pwMax;
        document.getElementById('credNewPassword').maxLength = maxLen;
        document.getElementById('credConfirmPassword').maxLength = maxLen;
        document.getElementById('submitCredentials').textContent = isAp ? 'Continuer' : 'Valider';
        this.setCredMessage('', '');
    }

    // Controles identiques au firmware (le firmware refait tous ces controles)
    validateCredentials() {
        const v = (id) => document.getElementById(id).value;
        const L = CRED_LIMITS;
        const mode = this.credMode;
        const values = {
            oldUsername: v('credOldUsername'),
            currentPassword: v('credCurrentPassword'),
            oldRoot: v('credOldRoot'),
            newUsername: v('credNewUsername'),
            apSsid: v('credApSsid'),
            newPassword: v('credNewPassword'),
            confirmPassword: v('credConfirmPassword'),
            adminPassword: v('credAdminPassword')
        };
        const checkNew = (min, max, oldValue) => {
            const len = this.byteLength(values.newPassword);
            if (len < min || len > max) return `Le nouveau mot de passe doit contenir ${min} à ${max} caractères.`;
            if (values.newPassword !== values.confirmPassword) return 'Les deux saisies du nouveau mot de passe sont différentes.';
            if (oldValue !== undefined && values.newPassword === oldValue) return 'Le nouveau mot de passe doit être différent de l’ancien.';
            return '';
        };
        const checkSsid = () => {
            const len = this.byteLength(values.apSsid);
            if (len < L.apSsidMin || len > L.apSsidMax || this.hasControlChars(values.apSsid)) {
                return `Nom du Wi-Fi de la carte : ${L.apSsidMin} à ${L.apSsidMax} caractères.`;
            }
            return '';
        };
        const needAdmin = this.remoteMode && (mode === 'username' || mode === 'password');
        if (needAdmin && !values.adminPassword) return { error: 'Mot de passe administrateur requis.' };

        if (mode === 'username') {
            if (!values.oldUsername || !values.currentPassword) return { error: 'Nom d’utilisateur actuel et mot de passe de connexion requis.' };
            const len = this.byteLength(values.newUsername);
            if (len < L.userMin || len > L.userMax || this.hasControlChars(values.newUsername) ||
                values.newUsername !== values.newUsername.trim()) {
                return { error: `Nouveau nom d’utilisateur : ${L.userMin} à ${L.userMax} caractères, sans espace au début ni à la fin.` };
            }
            if (values.newUsername === values.oldUsername) return { error: 'Le nouveau nom d’utilisateur doit être différent de l’actuel.' };
        } else if (mode === 'password') {
            if (!values.currentPassword) return { error: 'Mot de passe actuel requis.' };
            const err = checkNew(L.loginPwMin, L.pwMax, values.currentPassword);
            if (err) return { error: err };
        } else if (mode === 'root') {
            if (!values.oldRoot) return { error: 'Mot de passe administrateur actuel requis.' };
            const err = checkNew(L.rootPwMin, L.pwMax, values.oldRoot);
            if (err) return { error: err };
        } else if (mode === 'ap_name') {
            const err = checkSsid();
            if (err) return { error: err };
            if (this.settingsInfo.apSsid && values.apSsid === this.settingsInfo.apSsid) {
                return { error: 'Le nouveau nom doit être différent du nom actuel.' };
            }
            if (!values.adminPassword) return { error: 'Mot de passe administrateur actuel requis.' };
            values.newPassword = '';        // vide = mot de passe du Wi-Fi conserve
            values.confirmPassword = '';
        } else if (mode === 'ap_pass' || mode === 'ap') {
            if (mode === 'ap_pass' && this.settingsInfo.apSsid) values.apSsid = this.settingsInfo.apSsid;
            const ssidErr = checkSsid();
            if (ssidErr) return { error: ssidErr };
            const err = checkNew(L.apPwMin, L.apPwMax);
            if (err) return { error: err };
            if (!values.adminPassword) return { error: 'Mot de passe administrateur actuel requis.' };
        } else {
            return { error: 'Demande invalide.' };
        }
        return { values };
    }

    submitCredentials() {
        const check = this.validateCredentials();
        if (check.error) {
            this.setCredMessage(check.error, 'text-danger');
            return;
        }
        const mode = this.credMode;
        this.credPending = { mode, values: check.values };
        if (mode === 'ap' || mode === 'ap_name' || mode === 'ap_pass') {
            // Avertissement AVANT tout envoi : rien n'est enregistre sans "Confirmer"
            document.getElementById('apWarningText').textContent = this.remoteMode
                ? 'Les téléphones connectés au Wi-Fi de la carte seront déconnectés. Ils devront se reconnecter avec le nouveau nom ou le nouveau mot de passe.'
                : 'Votre téléphone va être déconnecté du Wi-Fi de la carte. Reconnectez-le ensuite avec le nouveau nom ou le nouveau mot de passe.';
            document.getElementById('apWarningDetail').textContent = (mode === 'ap_pass'
                ? 'Réseau : « ' + check.values.apSsid + ' » (nom inchangé), nouveau mot de passe.'
                : mode === 'ap_name'
                    ? 'Nouveau nom : « ' + check.values.apSsid + ' » (mot de passe inchangé).'
                    : 'Nouveau nom : « ' + check.values.apSsid + ' ».') +
                ' La carte redémarre environ 2 secondes après la confirmation.';
            document.getElementById('apWarningModal').classList.add('active');
            return;
        }
        this.sendCredentials();
    }

    async sendCredentials() {
        const pending = this.credPending;
        if (!pending) return;
        const submit = document.getElementById('submitCredentials');
        submit.disabled = true;
        this.setCredMessage(this.remoteMode ? 'Envoi signé à la carte…' : 'Vérification…', 'text-warning');
        try {
            if (this.remoteMode) {
                await this.sendRemoteCredentials(pending);
            } else {
                await this.sendLocalCredentials(pending);
            }
            this.onCredentialsChanged(pending);
        } catch (error) {
            this.setCredMessage(error.message, 'text-danger');
        } finally {
            submit.disabled = false;
        }
    }

    async sendLocalCredentials(pending) {
        const v = pending.values;
        let url = '/api/credentials/login';
        const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
        let body;
        if (pending.mode === 'username') {
            body = { mode: 'username', old_username: v.oldUsername, current_password: v.currentPassword,
                new_username: v.newUsername };
        } else if (pending.mode === 'password') {
            body = { mode: 'password', current_password: v.currentPassword,
                new_password: v.newPassword, confirm_password: v.confirmPassword };
        } else if (pending.mode === 'root') {
            url = '/api/credentials/root';
            body = { old_password: v.oldRoot, new_password: v.newPassword, confirm_password: v.confirmPassword };
        } else {
            // ap_name : mot de passe vide = conserve ; ap_pass : nom actuel renvoye tel quel
            url = '/api/credentials/ap';
            headers['X-Root-Password'] = v.adminPassword;
            body = { ssid: v.apSsid, password: v.newPassword, confirm_password: v.confirmPassword };
        }
        // Secrets dans le corps POST, jamais dans l'URL
        const response = await fetch(url, { method: 'POST', headers, body: new URLSearchParams(body), cache: 'no-store' });
        let result = {};
        try { result = await response.json(); } catch (error) { result = {}; }
        if (!response.ok || !result.success) {
            if (response.status === 401 && !result.error) throw new Error('Session expirée : reconnectez-vous.');
            throw new Error(result.error || ('Refusé (HTTP ' + response.status + ').'));
        }
        return result;
    }

    // Chiffre un champ pour l'envoi MQTT : 64 octets (complete par des 0) XOR
    // HMAC-SHA256(cle, "opendom-enc-v1\n" + requestId + "\n" + champ + "\n" + bloc).
    // Doit rester identique a decryptField() dans src/Remote.cpp.
    async encryptCredentialField(key, requestId, name, value) {
        const encoder = new TextEncoder();
        const bytes = encoder.encode(String(value));
        if (bytes.length > 64) throw new Error('Valeur trop longue (64 caractères maximum).');
        const buf = new Uint8Array(64);
        buf.set(bytes);
        for (let block = 0; block < 2; block++) {
            const label = 'opendom-enc-v1\n' + requestId + '\n' + name + '\n' + block;
            const stream = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(label)));
            for (let i = 0; i < 32; i++) buf[block * 32 + i] ^= stream[i];
        }
        return this.toHex(buf);
    }

    // Construit la demande MQTT signee (contexte "opendom-cred-v1", meme cle que "set")
    async buildRemoteCredentialRequest(pending, requestId, ts) {
        const v = pending.values;
        const adminPassword = pending.mode === 'root' ? v.oldRoot : v.adminPassword;
        const key = await this.getRemoteSigningKey(adminPassword);
        let operation;
        let fields;
        const payload = {};
        if (pending.mode === 'root') {
            operation = 'cred_root';
            fields = { new_password: v.newPassword, confirm_password: v.confirmPassword };
        } else if (pending.mode === 'username') {
            operation = 'cred_login';
            payload.mode = 'username';
            fields = { old_username: v.oldUsername, current_password: v.currentPassword, new_username: v.newUsername };
        } else if (pending.mode === 'password') {
            operation = 'cred_login';
            payload.mode = 'password';
            fields = { current_password: v.currentPassword, new_password: v.newPassword, confirm_password: v.confirmPassword };
        } else {
            operation = 'cred_ap';
            fields = { ssid: v.apSsid, password: v.newPassword, confirm_password: v.confirmPassword };
        }
        for (const name of Object.keys(fields)) {
            payload[name] = await this.encryptCredentialField(key, requestId, name, fields[name]);
        }
        const payloadJson = JSON.stringify(payload);
        const message = ['opendom-cred-v1', this.remoteBase, requestId, String(ts), operation, payloadJson].join('\n');
        const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
        return { operation, requestId, ts, payloadJson, sig: this.toHex(new Uint8Array(signature)) };
    }

    async sendRemoteCredentials(pending) {
        if (!this.remoteDeviceOnline) throw new Error('La carte est hors ligne : changement impossible pour le moment.');
        const requestId = this.createRemoteRequestId();
        const ts = Math.floor(Date.now() / 1000);
        const request = await this.buildRemoteCredentialRequest(pending, requestId, ts);
        return this.publishRemoteRequest(request);
    }

    onCredentialsChanged(pending) {
        const mode = pending.mode;
        this.hideCredentialsModal();
        if (mode === 'ap' || mode === 'ap_name' || mode === 'ap_pass') {
            this.renderSettingsInfo({ apSsid: pending.values.apSsid });
            this.showInternalNotification(mode === 'ap_pass'
                ? 'Mot de passe du Wi-Fi « ' + pending.values.apSsid + ' » modifié. La carte redémarre : reconnectez le téléphone avec le nouveau mot de passe.'
                : 'Wi-Fi de la carte renommé « ' + pending.values.apSsid + ' ». La carte redémarre : reconnectez le téléphone à ce nouveau nom.');
            if (!this.remoteMode) this.stopDataUpdates();
            return;
        }
        if (this.remoteMode) {
            if (mode === 'root') {
                this.remoteSigningKeyCache = null;
                this.handleLogout();
                document.getElementById('loginError').textContent =
                    'Mot de passe administrateur modifié. Reconnectez-vous et utilisez le nouveau mot de passe.';
            } else {
                this.showInternalNotification('Identifiants de connexion locale modifiés. Les sessions locales ont été fermées.');
            }
            return;
        }
        const message = mode === 'root'
            ? 'Mot de passe administrateur modifié. Reconnectez-vous.'
            : 'Identifiants modifiés. Reconnectez-vous avec les nouveaux identifiants.';
        this.forceRelogin(message);
    }

    // Session fermee par la carte (changement d'identifiants, delai, redemarrage)
    forceRelogin(message) {
        localStorage.removeItem('auth_token');
        localStorage.removeItem('current_user');
        this.authenticated = false;
        this.currentUser = '';
        this.rootPassword = null;
        this.stopDataUpdates();
        this.hideWifiBanner();
        this.showLoginScreen();
        document.getElementById('loginError').textContent = message;
    }

    // ===================== Bandeau Wi-Fi maison =====================
    hideWifiBanner() {
        const banner = document.getElementById('wifiBanner');
        if (banner) banner.classList.add('hidden');
    }

    // Texte insere avec textContent : le nom du Wi-Fi est echappe par le navigateur
    renderWifiBanner(state, ssid, seconds, timeout) {
        const banner = document.getElementById('wifiBanner');
        const text = document.getElementById('wifiBannerText');
        const link = document.getElementById('wifiBannerLink');
        const name = String(ssid || '');
        banner.classList.remove('searching', 'not-found');
        if (state === 'searching') {
            let line = 'Recherche du Wi-Fi « ' + name + ' »…';
            if (typeof seconds === 'number' && typeof timeout === 'number') {
                line += ' (' + Math.min(seconds, timeout) + ' s / ' + timeout + ' s)';
            }
            text.textContent = line;
            banner.classList.add('searching');
        } else if (state === 'not_found') {
            text.textContent = 'Wi-Fi « ' + name + ' » introuvable. Configurez un nouveau Wi-Fi.';
            banner.classList.add('not-found');
        } else {
            banner.classList.add('hidden');
            return;
        }
        link.classList.remove('hidden');
        banner.classList.remove('hidden');
    }

    async refreshWifiBanner() {
        if (this.remoteMode) return;
        try {
            const response = await fetch('/api/system', { cache: 'no-store' });
            if (response.status === 401) {
                if (this.authenticated) this.forceRelogin('Session fermée (identifiants modifiés ou délai dépassé) : reconnectez-vous.');
                return;
            }
            if (!response.ok) return;
            const data = await response.json();
            this.renderWifiBanner(data.wifiState, data.wifiSsid, data.wifiSearchSeconds, data.wifiSearchTimeout);
        } catch (error) {
            // Carte injoignable (redemarrage...) : on garde l'affichage actuel
        }
    }

    // A distance, une carte sans Wi-Fi maison est forcement hors ligne
    updateRemoteWifiBanner() {
        if (!this.remoteMode) return;
        const banner = document.getElementById('wifiBanner');
        const connected = this.remoteClient && this.remoteClient.connected;
        if (!connected || this.remoteDeviceOnline || !this.authenticated) {
            banner.classList.add('hidden');
            return;
        }
        banner.classList.remove('searching');
        banner.classList.add('not-found');
        document.getElementById('wifiBannerText').textContent =
            'Connecté au serveur, mais la carte ne répond pas sur le topic « ' + this.remoteBase + ' ». ' +
            'Vérifiez ce topic (majuscules comprises) : il doit être identique à celui de la carte. ' +
            'S’il est correct, la carte est éteinte ou n’a plus Internet : sur place, connectez-vous au Wi-Fi de la carte puis à http://192.168.4.1.';
        document.getElementById('wifiBannerLink').classList.add('hidden');
        banner.classList.remove('hidden');
    }

    startDataUpdates() {
        if (this.remoteMode) return;
        this.updateSensorData();
        this.updateActuatorData();
        this.updateInterval = setInterval(() => {
            if (this.authenticated) {
                this.updateSensorData();
                this.updateActuatorData();
            }
        }, 2000); // Update every 2 seconds
        // Etat du Wi-Fi maison (bandeau) et verification de la session
        this.refreshWifiBanner();
        if (this.wifiStatusInterval) clearInterval(this.wifiStatusInterval);
        this.wifiStatusInterval = setInterval(() => {
            if (this.authenticated) this.refreshWifiBanner();
        }, 5000);
    }

    stopDataUpdates() {
        if (this.updateInterval) {
            clearInterval(this.updateInterval);
            this.updateInterval = null;
        }
        if (this.wifiStatusInterval) {
            clearInterval(this.wifiStatusInterval);
            this.wifiStatusInterval = null;
        }
    }
}

// Global variable for app instance
let app;

// Initialize app when DOM is loaded
document.addEventListener('DOMContentLoaded', () => {
    app = new OpenDOMApp();
    window.startTime = Date.now();
});

// Add CSS for internal notifications
const style = document.createElement('style');
style.textContent = `
@keyframes slideIn {
    from { transform: translateX(100%); opacity: 0; }
    to { transform: translateX(0); opacity: 1; }
}

@keyframes slideOut {
    from { transform: translateX(0); opacity: 1; }
    to { transform: translateX(100%); opacity: 0; }
}

.internal-notification {
    max-width: 300px;
    word-wrap: break-word;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
}
`;
document.head.appendChild(style);
