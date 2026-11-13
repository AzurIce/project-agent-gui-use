@file:Suppress("DEPRECATION")

package dev.azurice.guiuse

import android.app.*
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ViewGroup
import android.widget.*

/** A local-only surface; test actions and replies never leave this application. */
@SuppressLint("ClickableViewAccessibility") // GestureDetector callbacks call performClick/performLongClick.
class DiagnosticsActivity : Activity() {
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var reply: TextView
    private var testPopup: PopupWindow? = null
    private val update = object : Runnable {
        override fun run() {
            val value = getSharedPreferences("diagnostics", MODE_PRIVATE).getString("reply", "none")
            val text = "Reply: $value"
            if (reply.text.toString() != text) reply.text = text
            handler.postDelayed(this, 250)
        }
    }
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 48, 32, 32) }
        content.isFocusableInTouchMode = true
        content.requestFocus()
        content.addView(TextView(this).apply { text = "GUI Use local test surface"; textSize = 22f })
        content.addView(EditText(this).apply { id = R.id.test_input; setText("Initial text"); hint = "Test input"; setSingleLine(true) })
        val counter = TextView(this).apply { id = R.id.test_counter; text = "Count: 0" }
        content.addView(counter)
        var count = 0
        content.addView(Button(this).apply { id = R.id.test_increment; text = "Increment"; setOnClickListener { count += 1; counter.text = "Count: $count" } })
        content.addView(CheckBox(this).apply { id = R.id.test_checkbox; text = "Local toggle" })
        reply = TextView(this).also { it.id = R.id.test_reply; content.addView(it) }
        content.addView(Button(this).apply { text = "Post local test notification"; setOnClickListener { TestNotifications.post(this@DiagnosticsActivity) } })
        var taps = 0
        var doubles = 0
        var longs = 0
        val gestures = TextView(this).apply { id = R.id.test_gesture_status; text = "Gestures: tap=0 double=0 long=0" }
        fun updateGestures() { gestures.text = "Gestures: tap=$taps double=$doubles long=$longs" }
        val target = Button(this).apply {
            id = R.id.test_gesture_target; text = "Gesture target"
            setOnClickListener { taps++; updateGestures() }
            setOnLongClickListener { longs++; updateGestures(); true }
        }
        val detector = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(event: MotionEvent) = true
            override fun onSingleTapConfirmed(event: MotionEvent): Boolean { target.performClick(); return true }
            override fun onDoubleTap(event: MotionEvent): Boolean { doubles++; updateGestures(); return true }
            override fun onLongPress(event: MotionEvent) { target.performLongClick() }
        })
        @Suppress("ClickableViewAccessibility")
        target.setOnTouchListener { _, event -> detector.onTouchEvent(event); true }
        content.addView(target)
        content.addView(gestures)
        val popupStatus = TextView(this).apply { id = R.id.test_popup_status; text = "Popup: untouched" }
        content.addView(popupStatus)
        val popupOpen = Button(this).apply { id = R.id.test_popup_open; text = "Open non-focusable popup" }
        popupOpen.setOnClickListener {
            testPopup?.dismiss()
            val panel = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL; setPadding(24, 24, 24, 24)
                setBackgroundColor(android.graphics.Color.rgb(55, 80, 115))
            }
            panel.addView(TextView(this).apply { text = "Independent popup menu"; setTextColor(android.graphics.Color.WHITE) })
            val action = Button(this).apply { id = R.id.test_popup_action; text = "Choose locally" }
            panel.addView(action)
            if (intent.getBooleanExtra("popup_sensitive", false)) panel.addView(EditText(this).apply {
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                setText("fake-popup-value")
            })
            val popup = PopupWindow(panel, 650, ViewGroup.LayoutParams.WRAP_CONTENT, false).apply {
                isOutsideTouchable = true
                setBackgroundDrawable(android.graphics.drawable.ColorDrawable(android.graphics.Color.TRANSPARENT))
                elevation = 12f
            }
            action.setOnClickListener { popupStatus.text = "Popup: chosen locally"; popup.dismiss() }
            testPopup = popup
            popup.showAsDropDown(popupOpen)
        }
        content.addView(popupOpen)
        if (intent.getBooleanExtra("sensitive", false)) content.addView(EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD; setText("fake-local-value")
        })
        repeat(40) { index -> content.addView(TextView(this).apply { text = "Test row $index"; setPadding(0, 16, 0, 16) }) }
        setContentView(ScrollView(this).apply { id = R.id.test_scroll; addView(content) })
    }
    override fun onResume() { super.onResume(); handler.post(update) }
    override fun onPause() { handler.removeCallbacks(update); super.onPause() }
    override fun onDestroy() { testPopup?.dismiss(); super.onDestroy() }
}

object TestNotifications {
    const val ID = 42
    fun post(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(NotificationChannel("gui-use-test", "Local automation tests", NotificationManager.IMPORTANCE_DEFAULT))
        val mutable = if (android.os.Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
        val reply = PendingIntent.getBroadcast(context, 42, Intent(context, TestReplyReceiver::class.java), PendingIntent.FLAG_UPDATE_CURRENT or mutable)
        val input = RemoteInput.Builder("local_reply").setLabel("Local reply").build()
        val action = Notification.Action.Builder(android.R.drawable.ic_menu_send, "Reply locally", reply).addRemoteInput(input).build()
        manager.notify(ID, Notification.Builder(context, "gui-use-test").setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("GUI Use test notification").setContentText("Local fixture; no external messages are sent.").addAction(action).build())
    }
    fun cancel(context: Context) { context.getSystemService(NotificationManager::class.java).cancel(ID) }
}

class TestReplyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val reply = RemoteInput.getResultsFromIntent(intent)?.getCharSequence("local_reply") ?: return
        context.getSharedPreferences("diagnostics", Context.MODE_PRIVATE).edit().putString("reply", reply.toString()).apply()
    }
}
