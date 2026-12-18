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

export function shareLabels(locale: NativeDeviceLocale) {
  const [title, waiting, control, view, sharing, stop, full, denied, ended] = labels[locale]
  return { title, waiting, control, view, sharing, stop, full, denied, ended }
}
