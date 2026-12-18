import type { NativeDeviceLocale } from './native-device-messages'

const labels: Record<NativeDeviceLocale, string[]> = {
  'zh': ["远程桌面","正在连接…","可控制","仅观看","正在共享屏幕","断开","全屏","无法共享，请检查被控端的录屏权限和图形会话。","连接已结束"],
  'zh-TW': ["遠端桌面","連線中…","可控制","僅檢視","正在分享螢幕","中斷","全螢幕","無法分享，請檢查遠端的錄影權限及圖形工作階段。","連線已結束"],
  'en': ["Remote desktop","Connecting…","Control","View only","Sharing screen","Disconnect","Full screen","Check screen recording permission and the desktop session on the other device.","Disconnected"],
  'ja': ["リモートデスクトップ","接続中…","操作可能","表示のみ","画面を共有中","切断","全画面","接続先で画面収録の許可とデスクトップセッションを確認してください。","切断しました"],
  'ko': ["원격 데스크톱","연결 중…","제어 가능","보기 전용","화면 공유 중","연결 끊기","전체 화면","대상 기기의 화면 기록 권한과 데스크톱 세션을 확인하세요.","연결 종료"],
  'de': ["Remotedesktop","Verbindung läuft…","Steuerung","Nur ansehen","Bildschirmfreigabe","Trennen","Vollbild","Bildschirmaufnahme und Desktopsitzung auf dem Zielgerät prüfen.","Getrennt"],
  'es': ["Escritorio remoto","Conectando…","Control","Solo ver","Compartiendo pantalla","Desconectar","Pantalla completa","Comprueba el permiso de grabación y la sesión gráfica del equipo remoto.","Desconectado"],
  'fr': ["Bureau distant","Connexion…","Contrôle","Lecture seule","Partage d’écran","Déconnecter","Plein écran","Vérifiez la permission de capture et la session graphique de l’appareil distant.","Déconnecté"],
  'pt': ["Área de trabalho remota","Conectando…","Controle","Só visualizar","Compartilhando tela","Desconectar","Tela cheia","Verifique a permissão de gravação e a sessão gráfica do dispositivo remoto.","Desconectado"],
  'ru': ["Удалённый рабочий стол","Подключение…","Управление","Просмотр","Показ экрана","Отключить","Во весь экран","Проверьте разрешение записи экрана и графический сеанс на удалённом устройстве.","Связь прервана"],
  'ar': ["سطح المكتب البعيد","جارٍ الاتصال…","تحكم","مشاهدة فقط","مشاركة الشاشة","قطع الاتصال","ملء الشاشة","تحقق من إذن تسجيل الشاشة وجلسة سطح المكتب على الجهاز البعيد.","انتهى الاتصال"],
  'tr': ["Uzak masaüstü","Bağlanıyor…","Denetim","Salt izleme","Ekran paylaşılıyor","Bağlantıyı kes","Tam ekran","Uzak aygıtta ekran kaydı iznini ve grafik oturumunu kontrol edin.","Bağlantı kesildi"],
}

type LoginMessages = [locked: string, signIn: string, lockHint: string, connecting: string, unavailable: string, noClient: string, rdp: string]
const loginMessages: Record<NativeDeviceLocale, LoginMessages> = {
  zh: ['Windows 已锁屏', '登录 Windows', '使用系统远程桌面登录 Windows，或等待对方解锁后自动恢复共享。', '正在连接 Windows 远程桌面…', '请在被控机上确认已启用 Windows 远程桌面（端口 3389），并要求 NLA 或 TLS。解锁后也可自动恢复共享。', '无法打开远程桌面客户端。请安装 Windows App、使用系统远程桌面连接或安装 FreeRDP 后重试。', '请在系统远程桌面客户端中操作。保持此窗口打开，断开会结束远程连接。'],
  'zh-TW': ['Windows 已鎖定', '登入 Windows', '使用系統遠端桌面登入 Windows，或等候對方解鎖後自動恢復分享。', '正在連線至 Windows 遠端桌面…', '請確認對方已啟用 Windows 遠端桌面（連接埠 3389），並要求 NLA 或 TLS。解鎖後也會恢復分享。', '請安裝 Windows App、使用系統遠端桌面連線或安裝 FreeRDP 後重試。', '請在遠端桌面用戶端操作並保持此視窗開啟。中斷連線會結束遠端連線。'],
  en: ['Windows is locked', 'Sign in to Windows', 'Sign in with Remote Desktop, or wait for screen sharing to resume when the PC is unlocked.', 'Connecting to Windows Remote Desktop…', 'Check that the remote PC allows Remote Desktop on port 3389 and requires NLA or TLS. Sharing also resumes on unlock.', 'Could not open a client. Use Windows App, Remote Desktop Connection or FreeRDP.', 'Continue in your Remote Desktop client. Keep this window open to stay connected.'],
  ja: ['Windows はロック中です', 'Windows にサインイン', 'リモート デスクトップでサインインするか、ロック解除後の共有再開をお待ちください。', 'Windows リモート デスクトップに接続中…', '接続先でリモート デスクトップとNLA または TLSが有効で、ポート 3389 を使用しているか確認してください。ロック解除後も共有が再開します。', 'Windows App、リモート デスクトップ接続、または FreeRDP をご利用ください。', 'リモート デスクトップで操作を続けてください。接続中はこのウィンドウを開いたままにしてください。'],
  ko: ['Windows 잠김', 'Windows 로그인', '원격 데스크톱으로 로그인하거나 잠금 해제 후 공유가 재개될 때까지 기다리세요.', 'Windows 원격 데스크톱에 연결 중…', '원격 PC에서 원격 데스크톱과 NLA 또는 TLS이 포트 3389에 설정되어 있는지 확인하세요. 잠금 해제 시 공유가 재개됩니다.', 'Windows App, 원격 데스크톱 연결 또는 FreeRDP를 사용하세요.', '원격 데스크톱에서 계속하세요. 연결을 유지하려면 이 창을 열어 두세요.'],
  de: ['Windows ist gesperrt', 'Bei Windows anmelden', 'Über Remotedesktop anmelden oder auf die Freigabe nach dem Entsperren warten.', 'Verbindung mit Remotedesktop wird hergestellt…', 'Prüfen Sie Remotedesktop und NLA oder TLS auf Port 3389 des Ziel-PCs. Die Freigabe wird nach dem Entsperren fortgesetzt.', 'Verwenden Sie Windows App, Remotedesktopverbindung oder FreeRDP.', 'Im Remotedesktop-Client fortfahren. Lassen Sie dieses Fenster für die Verbindung geöffnet.'],
  es: ['Windows bloqueado', 'Iniciar sesión en Windows', 'Usa Escritorio remoto o espera a que el equipo se desbloquee para reanudar la sesión.', 'Conectando a Escritorio remoto…', 'Comprueba Escritorio remoto y NLA o TLS en el puerto 3389 del equipo remoto. Al desbloquearlo se reanudará la sesión.', 'Usa Windows App, Conexión a Escritorio remoto o FreeRDP.', 'Continúa en el cliente de Escritorio remoto. Mantén esta ventana abierta para seguir conectado.'],
  fr: ['Windows est verrouillé', 'Se connecter à Windows', 'Utilisez le Bureau à distance ou attendez le déverrouillage pour reprendre le partage.', 'Connexion au Bureau à distance…', 'Vérifiez le Bureau à distance et NLA ou TLS sur le port 3389 du PC distant. Le partage reprend après déverrouillage.', 'Utilisez Windows App, Connexion Bureau à distance ou FreeRDP.', 'Continuez dans le client Bureau à distance. Gardez cette fenêtre ouverte pour rester connecté.'],
  pt: ['Windows bloqueado', 'Entrar no Windows', 'Use a Área de Trabalho Remota ou aguarde o desbloqueio para retomar o compartilhamento.', 'Conectando à Área de Trabalho Remota…', 'Verifique a Área de Trabalho Remota e NLA ou TLS na porta 3389 do PC remoto. O compartilhamento será retomado ao desbloquear.', 'Use o Windows App, a Conexão de Área de Trabalho Remota ou o FreeRDP.', 'Continue no cliente de Área de Trabalho Remota. Mantenha esta janela aberta para continuar conectado.'],
  ru: ['Windows заблокирована', 'Войти в Windows', 'Используйте удалённый рабочий стол или дождитесь разблокировки для возобновления показа.', 'Подключение к удалённому рабочему столу…', 'Проверьте удалённый рабочий стол и NLA или TLS на порту 3389 удалённого ПК. Показ возобновится после разблокировки.', 'Используйте Windows App, подключение к удалённому рабочему столу или FreeRDP.', 'Продолжите в клиенте удалённого рабочего стола. Не закрывайте это окно для сохранения подключения.'],
  ar: ['Windows مقفل', 'تسجيل الدخول إلى Windows', 'استخدم سطح المكتب البعيد أو انتظر إلغاء القفل لاستئناف المشاركة.', 'جارٍ الاتصال بسطح المكتب البعيد…', 'تحقق من تشغيل سطح المكتب البعيد وNLA أو TLS على المنفذ 3389 في الجهاز البعيد. تُستأنف المشاركة عند إلغاء القفل.', 'استخدم Windows App أو اتصال سطح المكتب البعيد أو FreeRDP.', 'تابع في عميل سطح المكتب البعيد واترك هذه النافذة مفتوحة لاستمرار الاتصال.'],
  tr: ['Windows kilitli', 'Windows oturumu aç', 'Uzak Masaüstü ile oturum açın veya paylaşımın devam etmesi için kilidin açılmasını bekleyin.', 'Uzak Masaüstüne bağlanılıyor…', 'Uzak bilgisayarda 3389 numaralı bağlantı noktasında Uzak Masaüstü ve NLA veya TLS ayarlarını kontrol edin. Kilit açılınca paylaşım devam eder.', 'Windows App, Uzak Masaüstü Bağlantısı veya FreeRDP kullanın.', 'Uzak Masaüstü istemcisinde devam edin. Bağlantı için bu pencereyi açık tutun.'],
}

export function shareLabels(locale: NativeDeviceLocale) {
  const [title, waiting, control, view, sharing, stop, full, denied, ended] = labels[locale]
  const [locked, signIn, lockHint, connecting, unavailable, noClient, rdp] = loginMessages[locale]
  return { title, waiting, control, view, sharing, stop, full, denied, ended,
    locked, signIn, lockHint, connecting, unavailable, noClient, rdp, native: 'Windows RDP' }
}
