package store.justbooks.app;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.view.View;
import androidx.appcompat.content.res.AppCompatResources;

/**
 * 義守書店 and 因為義，所以守。, shown from the moment the app opens.
 *
 * The page draws the same screen (#splash in site/index.html) once it has
 * loaded and takes over from this one, so the sizes here are that stylesheet's:
 * change one and the words jump at the handover.
 */
class LaunchView extends View {

    private final Drawable name;
    private final Drawable line;

    LaunchView(Context context) {
        super(context);
        name = AppCompatResources.getDrawable(context, R.drawable.launch_name);
        line = AppCompatResources.getDrawable(context, R.drawable.launch_line);
        setBackgroundColor(context.getColor(R.color.ink));
        setContentDescription(context.getString(R.string.launch_words));
        setClickable(true); // nothing under it should take a tap
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldW, int oldH) {
        float unit = Math.min(w * 0.31f, h * 0.155f);
        float top = h * 0.1f;

        float nameRight = w * 0.91f;
        name.setBounds(Math.round(nameRight - unit), Math.round(top), Math.round(nameRight), Math.round(top + unit * 1547 / 366));

        float lineWidth = unit * 0.27f;
        float lineLeft = Math.max(w * 0.12f, w * 0.91f - unit * 4);
        float lineBottom = top + unit * 4.227f;
        line.setBounds(Math.round(lineLeft), Math.round(lineBottom - lineWidth * 8.84f), Math.round(lineLeft + lineWidth), Math.round(lineBottom));
    }

    @Override
    protected void onDraw(Canvas canvas) {
        name.draw(canvas);
        line.draw(canvas);
    }
}
