import { app } from 'electron'

export const nativeDeviceLocales = ['en', 'zh', 'zh-TW', 'ja', 'ko', 'fr', 'es', 'de', 'pt', 'ru', 'ar', 'tr'] as const
export type NativeDeviceLocale = typeof nativeDeviceLocales[number]

export function normalizeNativeDeviceLocale(value: unknown): NativeDeviceLocale | null {
  if (typeof value !== 'string' || value.length > 64) return null
  const tag = value.trim().replaceAll('_', '-').toLowerCase()
  if (!tag) return null
  if (tag === 'zh' || tag.startsWith('zh-')) {
    return /(?:^|-)(hant|tw|hk|mo)(?:-|$)/.test(tag) ? 'zh-TW' : 'zh'
  }
  const primary = tag.split('-')[0]
  return (nativeDeviceLocales as readonly string[]).includes(primary) ? primary as NativeDeviceLocale : null
}

export function defaultNativeDeviceLocale(): NativeDeviceLocale {
  return normalizeNativeDeviceLocale(app.getLocale()) || 'en'
}

type Labels = { title: string; local: string; manage: string; name: string; address: string; add: string; remove: string; current: string; openNew: string; cancel: string; busy: string; failed: string; invalid: string; duplicate: string; unreachable: string; active: string; deleteConfirm: string; limit: string }
const messages: Record<NativeDeviceLocale, Labels> = {
  en: { title: 'Devices', local: 'localhost', manage: 'Manage devices…', name: 'Device name', address: 'Studio server address', add: 'Add device', remove: 'Delete', current: 'Current device', openNew: 'Open in new window', cancel: 'Cancel', busy: 'Checking connection…', failed: 'Could not complete the operation. Please try again.', invalid: 'Enter a name (1–80 characters) and an HTTP or HTTPS server root address without credentials.', duplicate: 'This server address is already saved.', unreachable: 'Could not reach this Studio server. Your current connection is unchanged.', limit: "You can save up to 50 remote devices.", active: 'You can’t delete the device used by this window.', deleteConfirm: 'Delete this saved connection? The device’s services and data will be retained.' },
  zh: { title: '设备', local: 'localhost', manage: '管理设备…', name: '设备名称', address: 'Studio 服务地址', add: '添加设备', remove: '删除', current: '当前设备', openNew: '在新窗口打开', cancel: '取消', busy: '正在检查连接…', failed: '操作失败，请重试。', invalid: '请输入 1–80 字的名称，以及不含账号密码的 HTTP 或 HTTPS 服务根地址。', duplicate: '该服务地址已添加。', unreachable: '无法连接此 Studio 服务，当前连接保持不变。', limit: "最多可保存 50 台远程设备。", active: '无法删除当前窗口正在使用的设备。', deleteConfirm: '删除这条连接配置？设备上的服务和数据会保留。' },
  'zh-TW': { title: '裝置', local: 'localhost', manage: '管理裝置…', name: '裝置名稱', address: 'Studio 服務位址', add: '新增裝置', remove: '刪除', current: '目前裝置', openNew: '在新視窗開啟', cancel: '取消', busy: '正在檢查連線…', failed: '操作失敗，請再試一次。', invalid: '請輸入 1–80 字的名稱，以及不含帳號密碼的 HTTP 或 HTTPS 服務根位址。', duplicate: '此服務位址已新增。', unreachable: '無法連線至此 Studio 服務，目前連線維持不變。', limit: "最多可儲存 50 台遠端裝置。", active: '無法刪除目前視窗正在使用的裝置。', deleteConfirm: '刪除此連線設定？裝置上的服務與資料會保留。' },
  ja: { title: 'デバイス', local: 'localhost', manage: 'デバイスを管理…', name: 'デバイス名', address: 'Studio サーバーアドレス', add: 'デバイスを追加', remove: '削除', current: '現在のデバイス', openNew: '新しいウィンドウで開く', cancel: 'キャンセル', busy: '接続を確認中…', failed: '操作できませんでした。再試行してください。', invalid: '1～80 文字の名前と、認証情報を含まない HTTP/HTTPS のルートアドレスを入力してください。', duplicate: 'このアドレスは登録済みです。', unreachable: 'サーバーに接続できません。現在の接続は維持されます。', limit: "最大 50 台のリモートデバイスを保存できます。", active: 'このウィンドウで使用中のデバイスは削除できません。', deleteConfirm: '接続設定を削除しますか？デバイスのサービスとデータは保持されます。' },
  ko: { title: '기기', local: 'localhost', manage: '기기 관리…', name: '기기 이름', address: 'Studio 서버 주소', add: '기기 추가', remove: '삭제', current: '현재 기기', openNew: '새 창에서 열기', cancel: '취소', busy: '연결 확인 중…', failed: '작업에 실패했습니다. 다시 시도하세요.', invalid: '1–80자의 이름과 인증 정보가 없는 HTTP/HTTPS 서버 루트 주소를 입력하세요.', duplicate: '이미 저장된 주소입니다.', unreachable: '서버에 연결할 수 없습니다. 현재 연결은 유지됩니다.', limit: "원격 기기는 최대 50개까지 저장할 수 있습니다.", active: '이 창에서 사용 중인 기기는 삭제할 수 없습니다.', deleteConfirm: '연결 설정을 삭제할까요? 기기의 서비스와 데이터는 유지됩니다.' },
  fr: { title: 'Appareils', local: 'localhost', manage: 'Gérer les appareils…', name: 'Nom de l’appareil', address: 'Adresse du serveur Studio', add: 'Ajouter', remove: 'Supprimer', current: 'Appareil actuel', openNew: 'Ouvrir dans une nouvelle fenêtre', cancel: 'Annuler', busy: 'Vérification de la connexion…', failed: 'Échec de l’opération. Réessayez.', invalid: 'Saisissez un nom de 1 à 80 caractères et une adresse racine HTTP/HTTPS sans identifiants.', duplicate: 'Cette adresse est déjà enregistrée.', unreachable: 'Serveur inaccessible. La connexion actuelle est conservée.', limit: "Vous pouvez enregistrer jusqu’à 50 appareils distants.", active: 'Impossible de supprimer l’appareil utilisé dans cette fenêtre.', deleteConfirm: 'Supprimer cette connexion ? Les services et données de l’appareil seront conservés.' },
  es: { title: 'Dispositivos', local: 'localhost', manage: 'Gestionar dispositivos…', name: 'Nombre del dispositivo', address: 'Dirección del servidor Studio', add: 'Añadir', remove: 'Eliminar', current: 'Dispositivo actual', openNew: 'Abrir en una ventana nueva', cancel: 'Cancelar', busy: 'Comprobando conexión…', failed: 'No se pudo completar la operación. Inténtalo de nuevo.', invalid: 'Introduce un nombre de 1–80 caracteres y una dirección raíz HTTP/HTTPS sin credenciales.', duplicate: 'Esta dirección ya está guardada.', unreachable: 'Servidor inaccesible. Se mantiene la conexión actual.', limit: "Puedes guardar hasta 50 dispositivos remotos.", active: 'No puedes eliminar el dispositivo que usa esta ventana.', deleteConfirm: '¿Eliminar esta conexión? Se conservarán los servicios y datos del dispositivo.' },
  de: { title: 'Geräte', local: 'localhost', manage: 'Geräte verwalten…', name: 'Gerätename', address: 'Studio-Serveradresse', add: 'Hinzufügen', remove: 'Löschen', current: 'Aktuelles Gerät', openNew: 'In neuem Fenster öffnen', cancel: 'Abbrechen', busy: 'Verbindung wird geprüft…', failed: 'Vorgang fehlgeschlagen. Bitte erneut versuchen.', invalid: 'Geben Sie einen Namen mit 1–80 Zeichen und eine HTTP/HTTPS-Stammadresse ohne Zugangsdaten ein.', duplicate: 'Diese Adresse ist bereits gespeichert.', unreachable: 'Server nicht erreichbar. Die aktuelle Verbindung bleibt bestehen.', limit: "Es können bis zu 50 entfernte Geräte gespeichert werden.", active: 'Das in diesem Fenster verwendete Gerät kann nicht gelöscht werden.', deleteConfirm: 'Diese Verbindung löschen? Dienste und Daten des Geräts bleiben erhalten.' },
  pt: { title: 'Dispositivos', local: 'localhost', manage: 'Gerir dispositivos…', name: 'Nome do dispositivo', address: 'Endereço do servidor Studio', add: 'Adicionar', remove: 'Eliminar', current: 'Dispositivo atual', openNew: 'Abrir em nova janela', cancel: 'Cancelar', busy: 'A verificar a ligação…', failed: 'Não foi possível concluir a operação. Tente novamente.', invalid: 'Introduza um nome com 1–80 caracteres e um endereço raiz HTTP/HTTPS sem credenciais.', duplicate: 'Este endereço já está guardado.', unreachable: 'Servidor inacessível. A ligação atual é mantida.', limit: "Você pode salvar até 50 dispositivos remotos.", active: 'Não é possível excluir o dispositivo usado nesta janela.', deleteConfirm: 'Eliminar esta ligação? Os serviços e dados do dispositivo serão mantidos.' },
  ru: { title: 'Устройства', local: 'localhost', manage: 'Управление устройствами…', name: 'Название устройства', address: 'Адрес сервера Studio', add: 'Добавить устройство', remove: 'Удалить', current: 'Текущее устройство', openNew: 'Открыть в новом окне', cancel: 'Отмена', busy: 'Проверка соединения…', failed: 'Не удалось выполнить операцию. Повторите попытку.', invalid: 'Введите название длиной 1–80 символов и корневой HTTP- или HTTPS-адрес сервера без учётных данных.', duplicate: 'Этот адрес уже сохранён.', unreachable: 'Сервер Studio недоступен. Текущее подключение сохранено.', active: 'Нельзя удалить устройство, используемое в этом окне.', deleteConfirm: 'Удалить это подключение? Службы и данные устройства будут сохранены.', limit: 'Можно сохранить до 50 удалённых устройств.' },
  ar: { title: 'الأجهزة', local: 'localhost', manage: 'إدارة الأجهزة…', name: 'اسم الجهاز', address: 'عنوان خادم Studio', add: 'إضافة جهاز', remove: 'حذف', current: 'الجهاز الحالي', openNew: 'فتح في نافذة جديدة', cancel: 'إلغاء', busy: 'جارٍ التحقق من الاتصال…', failed: 'تعذر إكمال العملية. حاول مرة أخرى.', invalid: 'أدخل اسماً من حرف إلى 80 حرفاً وعنوان HTTP أو HTTPS في جذر الخادم دون بيانات تسجيل الدخول.', duplicate: 'عنوان الخادم محفوظ بالفعل.', unreachable: 'تعذر الوصول إلى خادم Studio. سيبقى اتصالك الحالي.', active: 'لا يمكن حذف الجهاز المستخدم في هذه النافذة.', deleteConfirm: 'هل تريد حذف هذا الاتصال؟ ستبقى خدمات الجهاز وبياناته.', limit: 'يمكنك حفظ ما يصل إلى 50 جهازاً بعيداً.' },
  tr: { title: 'Cihazlar', local: 'localhost', manage: 'Cihazları yönet…', name: 'Cihaz adı', address: 'Studio sunucu adresi', add: 'Cihaz ekle', remove: 'Sil', current: 'Geçerli cihaz', openNew: 'Yeni pencerede aç', cancel: 'İptal', busy: 'Bağlantı denetleniyor…', failed: 'İşlem tamamlanamadı. Tekrar deneyin.', invalid: '1–80 karakterlik bir ad ve kimlik bilgileri içermeyen bir HTTP veya HTTPS sunucu kök adresi girin.', duplicate: 'Bu sunucu adresi zaten kayıtlı.', unreachable: 'Studio sunucusuna ulaşılamadı. Geçerli bağlantınız korunur.', active: 'Bu pencerede kullanılan cihaz silinemez.', deleteConfirm: 'Bu bağlantı silinsin mi? Cihazın hizmetleri ve verileri korunacaktır.', limit: 'En fazla 50 uzak cihaz kaydedebilirsiniz.' },
}
const extraEnglish = {
  manageTitle: 'Device management', description: 'Each device opens in its own window. If it’s already open, its window comes to the front.',
  savedDevices: 'Saved devices', remote: 'Remote', localHint: 'Studio running on this computer',
  addHint: 'Enter the Studio server address on your remote device.', saved: 'Device added',
  deleteTitle: 'Delete connection', target: 'Selected device',
  checkingHint: 'Verifying the Studio service on this device. Please wait.',
  retry: 'Try again', close: 'Close',
  elapsed: 'Waiting {seconds}s', storedLocally: 'Connections are saved on this computer.',
}
const extraMessages: Record<NativeDeviceLocale, Record<keyof typeof extraEnglish, string>> = {
  en: extraEnglish,
  zh: {
    manageTitle: '设备管理', description: '每台设备在独立窗口中打开。再次打开同一设备会将已有窗口置前。', savedDevices: '已保存的设备', remote: '远程',
    localHint: '使用此电脑上的 Studio 服务', addHint: '填写远程设备上 Studio 的服务地址。', saved: '设备已添加',
    deleteTitle: '删除连接', target: '目标设备',
    checkingHint: '正在验证此设备上的 Studio 服务，请稍候。', retry: '重试', close: '关闭',
    elapsed: '已等待 {seconds} 秒', storedLocally: '连接配置仅保存在此电脑上。',
  },
  'zh-TW': {
    manageTitle: '裝置管理', description: '每部裝置會在獨立視窗中開啟。再次開啟同一裝置會將原視窗移到最前方。', savedDevices: '已儲存的裝置', remote: '遠端',
    localHint: '使用此電腦上的 Studio 服務', addHint: '填寫遠端裝置上 Studio 的服務位址。', saved: '裝置已新增',
    deleteTitle: '刪除連線', target: '目標裝置',
    checkingHint: '正在驗證此裝置上的 Studio 服務，請稍候。', retry: '重試', close: '關閉',
    elapsed: '已等待 {seconds} 秒', storedLocally: '連線設定僅儲存在此電腦上。',
  },
  ja: {
    manageTitle: 'デバイス管理', description: 'デバイスごとに別のウィンドウが開きます。すでに開いている場合はそのウィンドウを前面に表示します。', savedDevices: '保存済みデバイス', remote: 'リモート',
    localHint: 'このコンピューターで実行中の Studio', addHint: 'リモートデバイスの Studio サーバーアドレスを入力してください。', saved: 'デバイスを追加しました',
    deleteTitle: '接続を削除', target: '選択したデバイス',
    checkingHint: 'このデバイスの Studio サービスを確認しています。しばらくお待ちください。', retry: '再試行', close: '閉じる',
    elapsed: '{seconds} 秒経過', storedLocally: '接続設定はこのコンピューターに保存されます。',
  },
  ko: {
    manageTitle: '기기 관리', description: '기기마다 별도의 창이 열립니다. 이미 열려 있으면 해당 창을 앞으로 가져옵니다.', savedDevices: '저장된 기기', remote: '원격',
    localHint: '이 컴퓨터에서 실행 중인 Studio', addHint: '원격 기기의 Studio 서버 주소를 입력하세요.', saved: '기기가 추가되었습니다',
    deleteTitle: '연결 삭제', target: '선택한 기기',
    checkingHint: '이 기기의 Studio 서비스를 확인하고 있습니다. 잠시 기다려 주세요.', retry: '다시 시도', close: '닫기',
    elapsed: '{seconds}초 경과', storedLocally: '연결 설정은 이 컴퓨터에 저장됩니다.',
  },
  fr: {
    manageTitle: 'Gestion des appareils', description: 'Chaque appareil a sa propre fenêtre. Si elle est déjà ouverte, elle passe au premier plan.', savedDevices: 'Appareils enregistrés', remote: 'Distant',
    localHint: 'Studio sur cet ordinateur', addHint: 'Saisissez l’adresse du serveur Studio de votre appareil distant.', saved: 'Appareil ajouté',
    deleteTitle: 'Supprimer la connexion', target: 'Appareil sélectionné',
    checkingHint: 'Vérification du service Studio de cet appareil. Veuillez patienter.', retry: 'Réessayer', close: 'Fermer',
    elapsed: 'Attente : {seconds} s', storedLocally: 'Les connexions sont enregistrées sur cet ordinateur.',
  },
  es: {
    manageTitle: 'Gestión de dispositivos', description: 'Cada dispositivo se abre en su propia ventana. Si ya está abierta, pasa al primer plano.', savedDevices: 'Dispositivos guardados', remote: 'Remoto',
    localHint: 'Studio en este ordenador', addHint: 'Introduce la dirección del servidor Studio de tu dispositivo remoto.', saved: 'Dispositivo añadido',
    deleteTitle: 'Eliminar conexión', target: 'Dispositivo seleccionado',
    checkingHint: 'Comprobando el servicio Studio de este dispositivo. Espera un momento.', retry: 'Reintentar', close: 'Cerrar',
    elapsed: 'Esperando {seconds} s', storedLocally: 'Las conexiones se guardan en este ordenador.',
  },
  de: {
    manageTitle: 'Geräteverwaltung', description: 'Jedes Gerät hat ein eigenes Fenster. Bereits geöffnete Fenster werden in den Vordergrund geholt.', savedDevices: 'Gespeicherte Geräte', remote: 'Remote',
    localHint: 'Studio auf diesem Computer', addHint: 'Geben Sie die Studio-Serveradresse des entfernten Geräts ein.', saved: 'Gerät hinzugefügt',
    deleteTitle: 'Verbindung löschen', target: 'Ausgewähltes Gerät',
    checkingHint: 'Der Studio-Dienst wird geprüft. Bitte warten.', retry: 'Erneut versuchen', close: 'Schließen',
    elapsed: '{seconds} s vergangen', storedLocally: 'Verbindungen werden auf diesem Computer gespeichert.',
  },
  pt: {
    manageTitle: 'Gestão de dispositivos', description: 'Cada dispositivo abre em sua própria janela. Se já estiver aberta, a janela vem para a frente.', savedDevices: 'Dispositivos guardados', remote: 'Remoto',
    localHint: 'Studio neste computador', addHint: 'Introduza o endereço do servidor Studio do dispositivo remoto.', saved: 'Dispositivo adicionado',
    deleteTitle: 'Eliminar ligação', target: 'Dispositivo selecionado',
    checkingHint: 'A verificar o serviço Studio deste dispositivo. Aguarde.', retry: 'Tentar novamente', close: 'Fechar',
    elapsed: 'A aguardar {seconds} s', storedLocally: 'As ligações são guardadas neste computador.',
  },
  ru: {
    manageTitle: 'Управление устройствами', description: 'Каждое устройство открывается в отдельном окне. Уже открытое окно перемещается на передний план.', savedDevices: 'Сохранённые устройства', remote: 'Удалённое',
    localHint: 'Studio на этом компьютере', addHint: 'Введите адрес сервера Studio на удалённом устройстве.', saved: 'Устройство добавлено',
    deleteTitle: 'Удалить подключение', target: 'Выбранное устройство',
    checkingHint: 'Проверяем службу Studio на этом устройстве. Подождите.', retry: 'Повторить', close: 'Закрыть',
    elapsed: 'Ожидание: {seconds} с', storedLocally: 'Подключения хранятся на этом компьютере.',
  },
  ar: {
    manageTitle: 'إدارة الأجهزة', description: 'يُفتح كل جهاز في نافذة مستقلة. إذا كانت مفتوحة بالفعل، تظهر في المقدمة.', savedDevices: 'الأجهزة المحفوظة', remote: 'بعيد',
    localHint: 'Studio يعمل على هذا الكمبيوتر', addHint: 'أدخل عنوان خادم Studio على جهازك البعيد.', saved: 'تمت إضافة الجهاز',
    deleteTitle: 'حذف الاتصال', target: 'الجهاز المحدد',
    checkingHint: 'جارٍ التحقق من خدمة Studio على هذا الجهاز. يرجى الانتظار.', retry: 'إعادة المحاولة', close: 'إغلاق',
    elapsed: 'انتظار {seconds} ث', storedLocally: 'تُحفظ الاتصالات على هذا الكمبيوتر.',
  },
  tr: {
    manageTitle: 'Cihaz yönetimi', description: 'Her cihaz ayrı bir pencerede açılır. Zaten açıksa o pencere öne gelir.', savedDevices: 'Kayıtlı cihazlar', remote: 'Uzak',
    localHint: 'Bu bilgisayarda çalışan Studio', addHint: 'Uzak cihazınızdaki Studio sunucusunun adresini girin.', saved: 'Cihaz eklendi',
    deleteTitle: 'Bağlantıyı sil', target: 'Seçilen cihaz',
    checkingHint: 'Bu cihazdaki Studio hizmeti doğrulanıyor. Lütfen bekleyin.', retry: 'Tekrar dene', close: 'Kapat',
    elapsed: '{seconds} sn bekleniyor', storedLocally: 'Bağlantılar bu bilgisayarda saklanır.',
  },
}
export type NativeDeviceLabels = Labels & typeof extraEnglish
export function nativeDeviceLabels(locale: NativeDeviceLocale = defaultNativeDeviceLocale()): NativeDeviceLabels {
  return { ...messages[locale], ...extraMessages[locale] }
}
