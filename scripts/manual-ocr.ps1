# Local Windows OCR. Input paths are supplied by the offline builder, never by HTTP clients.
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null=[Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]
$asTask=[System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {$_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation' + [char]96 + '1'} | Select-Object -First 1
function Wait-WinRtResult($operation,[Type]$resultType){
 $task=$asTask.MakeGenericMethod($resultType).Invoke($null,@($operation))
 return ,($task.GetAwaiter().GetResult())
}
$engine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('zh-Hans-CN'))
if(!$engine){throw 'Chinese OCR unavailable'}
foreach($name in $args){
 if($name -eq 'stdin'){
  $data=[Convert]::FromBase64String([Console]::ReadLine())
  $stream=[Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]::new()
  $writer=[Windows.Storage.Streams.DataWriter,Windows.Storage.Streams,ContentType=WindowsRuntime]::new($stream)
  $writer.WriteBytes($data)
  $null=Wait-WinRtResult ($writer.StoreAsync()) ([uint32])
  $null=$writer.DetachStream()
  $writer.Dispose()
  $stream.Seek(0)
 }else{
 $file=Wait-WinRtResult ([Windows.Storage.StorageFile]::GetFileFromPathAsync($name)) ([Windows.Storage.StorageFile])
 $stream=Wait-WinRtResult ($file.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
 }
 try {
  $decoder=Wait-WinRtResult ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  if(([long]$decoder.PixelWidth*$decoder.PixelHeight) -gt 24000000){throw "Image too large"}
  $factor=[math]::Min(2.0, [math]::Min(3400.0/[math]::Max($decoder.PixelWidth,$decoder.PixelHeight),[math]::Sqrt(9000000.0/($decoder.PixelWidth*$decoder.PixelHeight))))
  $allLines=@(foreach($zoom in @(1.0,$factor) | Select-Object -Unique){
  if($zoom -eq 1 -and $factor -lt 1){continue}
  $scale=[Windows.Graphics.Imaging.BitmapTransform,Windows.Graphics.Imaging,ContentType=WindowsRuntime]::new()
  $scale.ScaledWidth=[uint32]($decoder.PixelWidth*$zoom)
  $scale.ScaledHeight=[uint32]($decoder.PixelHeight*$zoom)
  $bitmap=Wait-WinRtResult ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,[Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore,$scale,[Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,[Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
  try {
   $result=Wait-WinRtResult ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
   $lines=@(foreach($line in $result.Lines){
    $box=@($line.Words[0].BoundingRect)[0]
    [ordered]@{t=($line.Text -replace '\s+','');x=[math]::Round($box.X/$bitmap.PixelWidth,2);y=[math]::Round($box.Y/$bitmap.PixelHeight,2)}
   })
   $lines
  }finally{$bitmap.Dispose()}
  })
  # Use a small, transient brightness grid to distinguish overlays and drawers.
  $scale.ScaledWidth=48
  $scale.ScaledHeight=30
  $grid=Wait-WinRtResult ($decoder.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,[Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore,$scale,[Windows.Graphics.Imaging.ExifOrientationMode]::RespectExifOrientation,[Windows.Graphics.Imaging.ColorManagementMode]::DoNotColorManage)) ([Windows.Graphics.Imaging.SoftwareBitmap])
  try {
   $buffer=[Windows.Storage.Streams.Buffer,Windows.Storage.Streams,ContentType=WindowsRuntime]::new(5760)
   $grid.CopyToBuffer($buffer)
   $reader=[Windows.Storage.Streams.DataReader,Windows.Storage.Streams,ContentType=WindowsRuntime]::FromBuffer($buffer)
   $pixels=[byte[]]::new(5760)
   $reader.ReadBytes($pixels)
   $reader.Dispose()
   function Get-PanelBrightness([int]$left,[int]$right,[int]$top,[int]$bottom){
    $sum=0
    for($y=$top;$y -lt $bottom;$y++){
     for($x=$left;$x -lt $right;$x++){$sum+=$pixels[4*($y*48+$x)+1]}
    }
    return [int]($sum/(($right-$left)*($bottom-$top)))
   }
   $left=Get-PanelBrightness 1 10 6 25
   $middle=Get-PanelBrightness 19 29 7 24
   $right=Get-PanelBrightness 40 47 6 25
   $layout=''
   if($middle -gt 195 -and $left -lt 175 -and $right -lt 175){$layout='modal'}
   elseif($left -lt 175 -and $middle -gt 195 -and $right -gt 195){$layout='drawer'}
   ConvertTo-Json -InputObject @{lines=$allLines;layout=$layout} -Depth 5 -Compress
  }finally{$grid.Dispose()}
 }finally{$stream.Dispose()}
}